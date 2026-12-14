use std::io::Cursor;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use browser_mcp_client::pipe_hub::{bind_named_pipe, serve_named_pipe_hub};
use browser_mcp_client::relay::BrowserRelay as HubRelay;
use browser_mcp_client::serve_mcp_stdio_stream;
use browser_mcp_server::bind_ws_listener;
use browser_mcp_server::node_relay::NodeRelay;
use browser_mcp_server::pipe_client::{run_named_pipe_client_loop, run_node_stream};
use browser_mcp_server::ws_server::{serve_ws, WsServerState};
use futures_util::{SinkExt, StreamExt};
use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, ImageFormat, RgbImage};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ClientOptions;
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
    ext_node_name: Option<&str>,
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
        "version": "0.2.0",
        "agent": ua,
    });
    if let Some(name) = ext_node_name {
        hello["nodeName"] = json!(name);
    }
    ws.send(Message::Text(hello.to_string().into()))
        .await
        .unwrap();

    let shot_b64_a = test_png_base64(800, 500, 64);
    let shot_b64_b = test_png_base64(800, 500, 200);
    let ua = ua.to_string();
    let ext_tag = ext_node_name.unwrap_or("").to_string();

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
            if matches!(msg_type, Some("welcome" | "hub_status" | "session_closed" | "sessions_sync")) {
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
                    let img = if shot_n % 2 == 1 {
                        &shot_b64_a
                    } else {
                        &shot_b64_b
                    };
                    json!({
                        "content": [
                            { "type": "image", "data": img, "mimeType": "image/png" },
                            { "type": "text", "text": format!("shot:{shot_n}") }
                        ]
                    })
                }
                _ => json!({
                    "content": [
                        { "type": "text", "text": format!("ok:{tool}:{session}:{ua}:{ext_tag}") }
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

async fn start_node(
    node_name: &str,
    pipe_name: &str,
    shutdown: CancellationToken,
) -> (std::sync::Arc<NodeRelay>, String, tokio::task::JoinHandle<()>, tokio::task::JoinHandle<()>) {
    let (listener, local_addr, _) = bind_ws_listener(Some("127.0.0.1:0"), None).await.unwrap();
    let ws_url = format!("ws://{local_addr}/ws/extension");
    let relay = NodeRelay::new(node_name.to_string(), local_addr.to_string(), local_addr.port());
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: None,
        allow_any_origin: false,
    };
    let ws_task = tokio::spawn({
        let s = shutdown.clone();
        async move { serve_ws(ws_state, listener, s).await.unwrap() }
    });
    let mut pipe_stream_opt = None;
    for _ in 0..100 {
        match ClientOptions::new().open(pipe_name) {
            Ok(s) => {
                pipe_stream_opt = Some(s);
                break;
            }
            Err(e) if matches!(e.raw_os_error(), Some(2) | Some(231)) => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(e) => panic!("failed to open pipe {pipe_name}: {e}"),
        }
    }
    let pipe_stream = pipe_stream_opt.expect("timed out opening pipe in start_node");
    let pipe_task = tokio::spawn({
        let r = relay.clone();
        let s = shutdown.clone();
        async move { run_node_stream(pipe_stream, r, s).await }
    });
    (relay, ws_url, ws_task, pipe_task)
}

#[tokio::test]
async fn e2e_multi_node_named_pipe_and_ws_routing() {
    let shutdown = CancellationToken::new();
    let pipe_name = format!(r"\\.\pipe\browser-mcp-e2e-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();
    let hub_relay = HubRelay::new();

    let hub_task = tokio::spawn(serve_named_pipe_hub(
        hub_relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));

    let (stdin_w, stdin_r) = tokio::io::duplex(64 * 1024);
    let (stdout_w, stdout_r) = tokio::io::duplex(64 * 1024);
    let mcp_task = tokio::spawn({
        let r = hub_relay.clone();
        let s = shutdown.clone();
        async move { serve_mcp_stdio_stream(stdin_r, stdout_w, r, "mcp-stdio", s).await.unwrap() }
    });

    // Start two distinct browser-mcp-server nodes (auto-assigned non-conflicting ports)
    let (_r1, ws1_url, ws1_task, p1_task) = start_node("office", &pipe_name, shutdown.clone()).await;
    let (_r2, ws2_url, ws2_task, p2_task) = start_node("sandbox", &pipe_name, shutdown.clone()).await;
    assert_ne!(ws1_url, ws2_url);

    // Non-extension origin must still be rejected
    let bad_req = ws1_url.as_str().into_client_request().unwrap();
    assert!(connect_async(bad_req).await.is_err());

    let (ltx1, mut lrx1) = mpsc::unbounded_channel();
    let (ltx2, mut lrx2) = mpsc::unbounded_channel();
    let ext1 = spawn_mock_extension(
        &ws1_url,
        "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        Some("edge-office"),
        Some("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        Some(ltx1),
        false,
    )
    .await;
    let ext2 = spawn_mock_extension(
        &ws2_url,
        "Mozilla/5.0 Chrome/132.0.0.0 Safari/537.36",
        None,
        Some("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        Some(ltx2),
        false,
    )
    .await;

    // Wait for both welcome events + hub registration of both browsers
    let welcome1 = tokio::time::timeout(Duration::from_secs(2), lrx1.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(welcome1["type"], "welcome");
    assert_eq!(welcome1["effectiveNodeName"], "edge-office");
    let _ = tokio::time::timeout(Duration::from_secs(2), lrx2.recv())
        .await
        .unwrap()
        .unwrap();

    for _ in 0..40 {
        if hub_relay.browser_count() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(hub_relay.node_count(), 2);
    assert_eq!(hub_relay.browser_count(), 2);

    let mut mcp_in = stdin_w;
    let mut mcp_out = BufReader::new(stdout_r);

    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26" }
        }),
    )
    .await;
    let init = recv_line(&mut mcp_out).await;
    assert_eq!(init["result"]["serverInfo"]["name"], "browser-mcp");

    send_line(
        &mut mcp_in,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await;

    send_line(
        &mut mcp_in,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let list_resp = recv_line(&mut mcp_out).await;
    assert_eq!(list_resp["result"]["tools"][0]["name"], "browser");
    assert!(list_resp["result"]["tools"][0]["inputSchema"]["properties"]["node"].is_object());

    // List browsers across both nodes
    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "browsers" } }
        }),
    )
    .await;
    let browsers_resp = recv_line(&mut mcp_out).await;
    let browsers_txt = browsers_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(browsers_txt.contains("[node=office, ext=edge-office]"), "txt={browsers_txt}");
    assert!(browsers_txt.contains("[node=sandbox]"), "txt={browsers_txt}");

    // Switch default target via extension nodeName ("edge-office")
    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "use_browser", "browser": "edge-office" } }
        }),
    )
    .await;
    let use_resp = recv_line(&mut mcp_out).await;
    assert!(use_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("[node=office]"));

    // Regular call hits office / edge-office
    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "snapshot" } }
        }),
    )
    .await;
    let snap1 = recv_line(&mut mcp_out).await;
    assert!(snap1["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("edge-office"));

    // One-shot node: "sandbox" routes that single call to sandbox node
    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "snapshot", "node": "sandbox" } }
        }),
    )
    .await;
    let snap2 = recv_line(&mut mcp_out).await;
    assert!(snap2["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Chrome/132"));

    // Explicit nodes action returns per-node status, ws:// endpoints, and extension names
    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "nodes" } }
        }),
    )
    .await;
    let nodes_resp = recv_line(&mut mcp_out).await;
    let nodes_txt = nodes_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(nodes_txt.contains("[name=office]"), "txt={nodes_txt}");
    assert!(nodes_txt.contains("[name=sandbox]"), "txt={nodes_txt}");
    assert!(nodes_txt.contains("ws://"), "txt={nodes_txt}");
    assert!(nodes_txt.contains("[ext=edge-office]"), "txt={nodes_txt}");

    // Explicit use_node switches default target to sandbox
    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "use_node", "node": "sandbox" } }
        }),
    )
    .await;
    let use_node_resp = recv_line(&mut mcp_out).await;
    assert!(use_node_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("[node=sandbox]"));

    // Closing MCP stdio sends session_closed to extensions
    drop(mcp_in);
    mcp_task.await.unwrap();

    let mut saw_closed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(100), lrx1.recv()).await {
            if ev.get("type").and_then(Value::as_str) == Some("session_closed")
                && ev.get("session").and_then(Value::as_str) == Some("mcp-stdio")
            {
                saw_closed = true;
                break;
            }
        }
    }
    assert!(saw_closed, "expected session_closed notification on extension 1");

    ext1.abort();
    ext2.abort();
    shutdown.cancel();
    ws1_task.await.unwrap();
    ws2_task.await.unwrap();
    p1_task.await.unwrap();
    p2_task.await.unwrap();
    hub_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn e2e_node_auto_reconnects_and_disconnect_fast_fails() {
    let shutdown = CancellationToken::new();
    let pipe_name = format!(r"\\.\pipe\browser-mcp-reconn-{}", Uuid::new_v4());

    // Start Node BEFORE Hub exists
    let (listener, local_addr, _) = bind_ws_listener(Some("127.0.0.1:0"), None).await.unwrap();
    let ws_url = format!("ws://{local_addr}/ws/extension");
    let node_relay = NodeRelay::new("early-node".into(), local_addr.to_string(), local_addr.port());
    let ws_state = WsServerState {
        relay: node_relay.clone(),
        token: None,
        allow_any_origin: false,
    };
    let ws_task = tokio::spawn({
        let s = shutdown.clone();
        async move { serve_ws(ws_state, listener, s).await.unwrap() }
    });
    let node_shutdown = CancellationToken::new();
    let client_loop_task = tokio::spawn({
        let r = node_relay.clone();
        let p = pipe_name.clone();
        let s = node_shutdown.clone();
        async move { run_named_pipe_client_loop(r, p, s).await }
    });

    let (ltx, mut lrx) = mpsc::unbounded_channel();
    let ext = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/131.0.0.0",
        Some("early-ext"),
        Some("chrome-extension://cccccccccccccccccccccccccccccccc"),
        Some(ltx),
        true, // stall evaluate calls so we can test disconnect fast-fail
    )
    .await;

    let welcome = tokio::time::timeout(Duration::from_secs(2), lrx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(welcome["hubConnected"], false);

    // Now start the Hub!
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();
    let hub_relay = HubRelay::new();
    let hub_task = tokio::spawn(serve_named_pipe_hub(
        hub_relay.clone(),
        pipe_name,
        first_pipe,
        shutdown.clone(),
    ));

    // Extension receives hub_status hubConnected=true once node connects
    let mut hub_up = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(100), lrx.recv()).await {
            if ev.get("type").and_then(Value::as_str) == Some("hub_status")
                && ev.get("hubConnected").and_then(Value::as_bool) == Some(true)
            {
                hub_up = true;
                break;
            }
        }
    }
    assert!(hub_up, "node did not reconnect automatically once hub appeared");
    for _ in 0..20 {
        if hub_relay.browser_count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(hub_relay.browser_count(), 1);

    // Kill node pipe loop mid-flight -> pending hub call must fail fast (< 1.5s)
    let started = std::time::Instant::now();
    let ns = node_shutdown.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        ns.cancel();
    });
    let err = hub_relay
        .call(
            "s-fast",
            "browser_evaluate",
            json!({ "script": "1+1" }),
            Duration::from_secs(30),
        )
        .await
        .unwrap_err();
    assert!(err.contains("disconnected"), "err={err}");
    assert!(started.elapsed() < Duration::from_secs(2));

    ext.abort();
    client_loop_task.await.unwrap();
    shutdown.cancel();
    ws_task.await.unwrap();
    hub_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn e2e_gif_recording_across_hub_node_ws() {
    let shutdown = CancellationToken::new();
    let pipe_name = format!(r"\\.\pipe\browser-mcp-gif-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();
    let hub_relay = HubRelay::new();

    let hub_task = tokio::spawn(serve_named_pipe_hub(
        hub_relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));

    let (stdin_w, stdin_r) = tokio::io::duplex(64 * 1024);
    let (stdout_w, stdout_r) = tokio::io::duplex(64 * 1024);
    let mcp_task = tokio::spawn({
        let r = hub_relay.clone();
        let s = shutdown.clone();
        async move { serve_mcp_stdio_stream(stdin_r, stdout_w, r, "mcp-stdio", s).await.unwrap() }
    });

    let (_r, ws_url, ws_task, pipe_task) = start_node("studio", &pipe_name, shutdown.clone()).await;
    let ext = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/132.0.0.0 Edg/132.0.0.0",
        None,
        Some("chrome-extension://dddddddddddddddddddddddddddddddd"),
        None,
        false,
    )
    .await;

    for _ in 0..40 {
        if hub_relay.browser_count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(hub_relay.browser_count(), 1);

    let out_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/e2e-gif");
    let _ = std::fs::remove_dir_all(&out_dir);
    let gif_path = out_dir.join("multi-node-demo.gif");

    let mut mcp_in = stdin_w;
    let mut mcp_out = BufReader::new(stdout_r);

    send_line(
        &mut mcp_in,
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
    let start_res = recv_line(&mut mcp_out).await;
    assert_eq!(start_res["result"]["isError"], false, "start={start_res}");

    for (req_id, x, y) in [(2, 120, 140), (3, 300, 220)] {
        send_line(
            &mut mcp_in,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/call",
                "params": { "name": "browser", "arguments": { "action": "click", "x": x, "y": y } }
            }),
        )
        .await;
        let clk_res = recv_line(&mut mcp_out).await;
        assert_ne!(clk_res["result"]["isError"], true, "clk={clk_res}");
    }

    send_line(
        &mut mcp_in,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "record", "op": "stop" } }
        }),
    )
    .await;
    let stop_res = recv_line(&mut mcp_out).await;
    assert_eq!(stop_res["result"]["isError"], false);
    let stop_txt = stop_res["result"]["content"][0]["text"].as_str().unwrap();
    assert!(stop_txt.contains("GIF recording saved"), "stop_txt={stop_txt}");

    let bytes = std::fs::read(&gif_path).unwrap();
    assert!(bytes.starts_with(b"GIF89a"));
    let frames = GifDecoder::new(Cursor::new(bytes))
        .unwrap()
        .into_frames()
        .collect_frames()
        .unwrap();
    assert!(frames.len() >= 2, "expected >=2 GIF frames, got {}", frames.len());

    let _ = std::fs::remove_dir_all(&out_dir);
    drop(mcp_in);
    ext.abort();
    mcp_task.await.unwrap();
    shutdown.cancel();
    ws_task.await.unwrap();
    pipe_task.await.unwrap();
    hub_task.await.unwrap().unwrap();
}
