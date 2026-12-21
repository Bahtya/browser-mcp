use std::io::Cursor;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use browser_mcp_client::{connect_named_pipe, probe_mcp_stream};
use browser_mcp_server::pipe_server::{bind_named_pipe, serve_named_pipe_on_first_instance};
use browser_mcp_server::relay::BrowserRelay;
use browser_mcp_server::ws_server::{serve_ws, WsServerState};
use futures_util::{SinkExt, StreamExt};
use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, ImageFormat, RgbImage};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn test_png_base64(width: u32, height: u32, blue: u8) -> String {
    let img = RgbImage::from_fn(width, height, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, blue])
    });
    let mut bytes = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut bytes, ImageFormat::Png)
        .unwrap();
    BASE64_STANDARD.encode(bytes.into_inner())
}

async fn send_line<W: AsyncWriteExt + Unpin>(w: &mut W, v: &Value) {
    let mut line = serde_json::to_vec(v).unwrap();
    line.push(b'\n');
    w.write_all(&line).await.unwrap();
    w.flush().await.unwrap();
}

async fn recv_line<R: tokio::io::AsyncRead + Unpin>(r: &mut BufReader<R>) -> Value {
    let mut s = String::new();
    let n = r.read_line(&mut s).await.unwrap();
    assert!(n > 0, "unexpected EOF reading MCP response");
    serde_json::from_str(s.trim()).unwrap()
}

async fn spawn_mock_extension(
    ws_url: &str,
    ua: &str,
    node_name: Option<&str>,
    origin: Option<&str>,
    lifecycle_tx: Option<mpsc::UnboundedSender<Value>>,
    stall_evaluate: bool,
) -> tokio::task::JoinHandle<()> {
    let mut req = ws_url.into_client_request().unwrap();
    if let Some(orig) = origin {
        req.headers_mut().insert("Origin", orig.parse().unwrap());
    }
    let (mut ws, _) = connect_async(req).await.unwrap();
    let mut hello = json!({
        "type": "hello",
        "version": "0.3.0",
        "agent": ua,
    });
    if let Some(name) = node_name {
        hello["nodeName"] = json!(name);
    }
    ws.send(Message::Text(hello.to_string().into()))
        .await
        .unwrap();

    let shot_a = test_png_base64(800, 500, 64);
    let shot_b = test_png_base64(800, 500, 200);
    let ua = ua.to_string();
    let tag = node_name.unwrap_or("").to_string();

    tokio::spawn(async move {
        let mut shot_n = 0usize;
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let msg_type = v.get("type").and_then(Value::as_str);
            if msg_type == Some("ping") {
                let _ = ws
                    .send(Message::Text(json!({ "type": "pong" }).to_string().into()))
                    .await;
                continue;
            }
            if matches!(msg_type, Some("welcome" | "session_closed" | "sessions_sync")) {
                if let Some(ltx) = &lifecycle_tx {
                    let _ = ltx.send(v);
                }
                continue;
            }

            let Some(id) = v.get("id").and_then(Value::as_str) else {
                continue;
            };
            let tool = v.get("tool").and_then(Value::as_str).unwrap_or("");
            let session = v.get("session").and_then(Value::as_str).unwrap_or("");

            if tool == "browser_evaluate" && stall_evaluate {
                tokio::time::sleep(Duration::from_secs(60)).await;
                continue;
            }

            let result = match tool {
                "browser_screenshot" => {
                    shot_n += 1;
                    let img = if shot_n % 2 == 1 { &shot_a } else { &shot_b };
                    json!({
                        "content": [
                            { "type": "image", "data": img, "mimeType": "image/png" },
                            { "type": "text", "text": format!("shot:{shot_n}") }
                        ]
                    })
                }
                _ => json!({
                    "content": [
                        { "type": "text", "text": format!("ok:{tool}:{session}:{tag}:{ua}") }
                    ]
                }),
            };

            let _ = ws
                .send(Message::Text(
                    json!({ "id": id, "result": result }).to_string().into(),
                ))
                .await;
        }
    })
}

async fn start_server() -> (
    std::sync::Arc<BrowserRelay>,
    String,
    String,
    CancellationToken,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<std::io::Result<()>>,
) {
    let shutdown = CancellationToken::new();
    let pipe_name = format!(r"\\.\pipe\browser-mcp-e2e-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{local_addr}/ws/extension");
    let relay = BrowserRelay::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: None,
        allow_any_origin: false,
    };

    let ws_task = tokio::spawn({
        let s = shutdown.clone();
        async move { serve_ws(ws_state, listener, s).await.unwrap() }
    });
    let pipe_task = tokio::spawn(serve_named_pipe_on_first_instance(
        relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));
    (relay, pipe_name, ws_url, shutdown, ws_task, pipe_task)
}

#[tokio::test]
async fn e2e_multi_client_and_multi_extension_nodes() {
    let (relay, pipe_name, ws_url, shutdown, ws_task, pipe_task) = start_server().await;

    // Two distinct Chromium extension nodes connect to the SINGLE server WS port
    let (ltx1, mut lrx1) = mpsc::unbounded_channel();
    let (ltx2, mut lrx2) = mpsc::unbounded_channel();
    let ext1 = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        Some("office"),
        Some("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        Some(ltx1),
        false,
    )
    .await;
    let ext2 = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/132.0.0.0 Safari/537.36",
        Some("sandbox"),
        Some("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        Some(ltx2),
        false,
    )
    .await;

    let w1 = tokio::time::timeout(Duration::from_secs(2), lrx1.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(w1["type"], "welcome");
    assert_eq!(w1["nodeName"], "office");
    let w2 = tokio::time::timeout(Duration::from_secs(2), lrx2.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(w2["type"], "welcome");
    assert_eq!(w2["nodeName"], "sandbox");
    assert_eq!(relay.node_count(), 2);

    // Probe check via lightweight client
    let probe_stream = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let probe = probe_mcp_stream(probe_stream, pipe_name.clone())
        .await
        .unwrap();
    assert_eq!(probe.server_name.as_deref(), Some("browser-mcp"));
    assert_eq!(probe.tools.len(), 1);
    assert_eq!(probe.tools[0].name, "browser");

    // Two CONCURRENT Named Pipe MCP client sessions share the same server + nodes
    let c1 = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let c2 = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let (c1r, mut c1w) = tokio::io::split(c1);
    let (c2r, mut c2w) = tokio::io::split(c2);
    let mut c1r = BufReader::new(c1r);
    let mut c2r = BufReader::new(c2r);

    // Client 1 lists nodes and binds itself to "office"
    send_line(
        &mut c1w,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "nodes" } }
        }),
    )
    .await;
    let nodes_res = recv_line(&mut c1r).await;
    let nodes_txt = nodes_res["result"]["content"][0]["text"].as_str().unwrap();
    assert!(nodes_txt.contains("[name=office]"), "txt={nodes_txt}");
    assert!(nodes_txt.contains("[name=sandbox]"), "txt={nodes_txt}");

    send_line(
        &mut c1w,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "use_node", "node": "office" } }
        }),
    )
    .await;
    let use1 = recv_line(&mut c1r).await;
    assert!(use1["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("[name=office]"));

    // Client 2 concurrently uses "sandbox" via one-shot node override
    send_line(
        &mut c2w,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "snapshot", "node": "sandbox" } }
        }),
    )
    .await;
    send_line(
        &mut c1w,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "snapshot" } }
        }),
    )
    .await;
    let snap2 = recv_line(&mut c2r).await;
    let snap1 = recv_line(&mut c1r).await;
    let t1 = snap1["result"]["content"][0]["text"].as_str().unwrap();
    let t2 = snap2["result"]["content"][0]["text"].as_str().unwrap();
    assert!(t1.contains(":office:"), "t1={t1}");
    assert!(t2.contains(":sandbox:"), "t2={t2}");
    // Sessions have distinct pipe IDs
    assert_ne!(
        t1.split(':').nth(2).unwrap_or(""),
        t2.split(':').nth(2).unwrap_or("")
    );

    // Closing Client 1 broadcasts session_closed while Client 2 keeps working
    drop(c1w);
    drop(c1r);
    let mut saw_closed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(100), lrx1.recv()).await {
            if ev.get("type").and_then(Value::as_str) == Some("session_closed") {
                saw_closed = true;
                break;
            }
        }
    }
    assert!(saw_closed, "expected session_closed after client 1 disconnected");

    send_line(
        &mut c2w,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "snapshot", "node": "office" } }
        }),
    )
    .await;
    let snap2_after = recv_line(&mut c2r).await;
    assert!(snap2_after["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains(":office:"));

    drop(c2w);
    ext1.abort();
    ext2.abort();
    shutdown.cancel();
    ws_task.await.unwrap();
    pipe_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn e2e_origin_check_and_extension_disconnect_fast_fails() {
    let (relay, pipe_name, ws_url, shutdown, ws_task, pipe_task) = start_server().await;

    // Non-extension origin must be rejected
    let bad_req = ws_url.as_str().into_client_request().unwrap();
    assert!(connect_async(bad_req).await.is_err());

    let ext = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/131.0.0.0",
        Some("fragile"),
        Some("chrome-extension://cccccccccccccccccccccccccccccccc"),
        None,
        true,
    )
    .await;

    for _ in 0..40 {
        if relay.node_count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(relay.node_count(), 1);

    let snap = relay.status_snapshot();
    assert_eq!(snap["count"], 1);
    assert_eq!(snap["nodes"][0]["nodeName"], "fragile");

    let client = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let (cr, mut cw) = tokio::io::split(client);
    let mut cr = BufReader::new(cr);

    let started = std::time::Instant::now();
    send_line(
        &mut cw,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "evaluate", "script": "1+1" } }
        }),
    )
    .await;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        ext.abort();
    });
    let resp = recv_line(&mut cr).await;
    assert_eq!(resp["result"]["isError"], true);
    assert!(resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("disconnected"));
    assert!(started.elapsed() < Duration::from_secs(2));

    drop(cw);
    shutdown.cancel();
    ws_task.await.unwrap();
    pipe_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn e2e_gif_recording_with_named_node() {
    let (relay, pipe_name, ws_url, shutdown, ws_task, pipe_task) = start_server().await;

    let ext = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/132.0.0.0 Edg/132.0.0.0",
        Some("studio"),
        Some("chrome-extension://dddddddddddddddddddddddddddddddd"),
        None,
        false,
    )
    .await;
    for _ in 0..40 {
        if relay.node_count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let out_dir =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/e2e-gif");
    let _ = std::fs::remove_dir_all(&out_dir);
    let gif_path = out_dir.join("single-server-demo.gif");

    let client = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let (cr, mut cw) = tokio::io::split(client);
    let mut cr = BufReader::new(cr);

    send_line(
        &mut cw,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": {
                    "action": "record",
                    "op": "start",
                    "mode": "auto",
                    "outputPath": gif_path.to_string_lossy()
                }
            }
        }),
    )
    .await;
    let start_res = recv_line(&mut cr).await;
    assert_eq!(start_res["result"]["isError"], false, "start={start_res}");

    for (req_id, x, y) in [(2, 120, 140), (3, 300, 220)] {
        send_line(
            &mut cw,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/call",
                "params": { "name": "browser", "arguments": { "action": "click", "x": x, "y": y } }
            }),
        )
        .await;
        let clk_res = recv_line(&mut cr).await;
        assert_ne!(clk_res["result"]["isError"], true, "clk={clk_res}");
    }

    send_line(
        &mut cw,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "record", "op": "stop" } }
        }),
    )
    .await;
    let stop_res = recv_line(&mut cr).await;
    assert_eq!(stop_res["result"]["isError"], false);
    assert!(stop_res["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("GIF recording saved"));

    let bytes = std::fs::read(&gif_path).unwrap();
    assert!(bytes.starts_with(b"GIF89a"));
    let frames = GifDecoder::new(Cursor::new(bytes))
        .unwrap()
        .into_frames()
        .collect_frames()
        .unwrap();
    assert!(frames.len() >= 2);

    let _ = std::fs::remove_dir_all(&out_dir);
    drop(cw);
    ext.abort();
    shutdown.cancel();
    ws_task.await.unwrap();
    pipe_task.await.unwrap().unwrap();
}
