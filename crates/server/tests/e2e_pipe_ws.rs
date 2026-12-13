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
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn test_png_base64(width: u32, height: u32) -> String {
    let img = RgbImage::from_fn(width, height, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, 64])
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
    origin: Option<&str>,
) -> tokio::task::JoinHandle<()> {
    let mut req = ws_url.into_client_request().unwrap();
    if let Some(orig) = origin {
        req.headers_mut()
            .insert("Origin", orig.parse().unwrap());
    }
    let (mut ws, _) = connect_async(req).await.unwrap();
    ws.send(Message::Text(
        json!({
            "type": "hello",
            "version": "0.1.0",
            "agent": ua,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let shot_b64 = test_png_base64(1600, 900);
    let ua = ua.to_string();

    tokio::spawn(async move {
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if v.get("type").and_then(Value::as_str) == Some("ping") {
                let _ = ws
                    .send(Message::Text(json!({ "type": "pong" }).to_string().into()))
                    .await;
                continue;
            }
            let Some(id) = v.get("id").and_then(Value::as_str) else {
                continue;
            };
            let tool = v.get("tool").and_then(Value::as_str).unwrap_or("");
            let session = v.get("session").and_then(Value::as_str).unwrap_or("");
            let args = v.get("args").cloned().unwrap_or_else(|| json!({}));

            let result = match tool {
                "browser_screenshot" => json!({
                    "content": [
                        { "type": "image", "data": shot_b64, "mimeType": "image/png" },
                        { "type": "text", "text": "t1: Example" }
                    ]
                }),
                "browser_network" => json!({
                    "content": [
                        { "type": "text", "text": format!("session={session} filter={}", args.get("filter").and_then(Value::as_str).unwrap_or("")) }
                    ]
                }),
                "browser_evaluate" => json!({
                    "isError": true,
                    "content": [
                        { "type": "text", "text": "PERMISSION_DENIED: User rejected evaluate on example.com" }
                    ]
                }),
                _ => json!({
                    "content": [
                        { "type": "text", "text": format!("ok:{tool}:{session}:{ua}") }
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

#[tokio::test]
async fn e2e_named_pipe_and_ws_relay_flow() {
    let relay = BrowserRelay::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let pipe_name = format!(r"\\.\pipe\browser-mcp-test-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();

    let shutdown = CancellationToken::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: Some("secret-token".to_string()),
        allow_any_origin: false,
    };

    let ws_task = tokio::spawn(serve_ws(ws_state, listener, shutdown.clone()));
    let pipe_task = tokio::spawn(serve_named_pipe_on_first_instance(
        relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));

    // Reject missing token and non-extension origin.
    let bad_origin = format!("ws://{addr}/ws/extension?token=secret-token")
        .into_client_request()
        .unwrap();
    assert!(connect_async(bad_origin).await.is_err());

    let mut bad_token = format!("ws://{addr}/ws/extension?token=wrong")
        .into_client_request()
        .unwrap();
    bad_token
        .headers_mut()
        .insert("Origin", "chrome-extension://test".parse().unwrap());
    assert!(connect_async(bad_token).await.is_err());

    // Connect two mock browsers (Chrome then Edge).
    let ws_url = format!("ws://{addr}/ws/extension?token=secret-token");
    let _ext1 = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36",
        Some("chrome-extension://ext1"),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let _ext2 = spawn_mock_extension(
        &ws_url,
        "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        Some("chrome-extension://ext2"),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(relay.conn_count(), 2);

    // 1. Run client probe helper (--check / --list-tools core) over Named Pipe.
    let probe_pipe = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let probe = probe_mcp_stream(probe_pipe, pipe_name.clone())
        .await
        .unwrap();
    assert_eq!(probe.server_name.as_deref(), Some("browser-mcp"));
    assert_eq!(probe.tools.len(), 1);
    assert_eq!(probe.tools[0].name, "browser");

    // 2. Open two concurrent Named Pipe sessions and verify session isolation & tools.
    let p1 = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let p2 = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();

    let (r1, mut w1) = tokio::io::split(p1);
    let (r2, mut w2) = tokio::io::split(p2);
    let mut r1 = BufReader::new(r1);
    let mut r2 = BufReader::new(r2);

    // Session 1 initializes, sends notification (no reply expected), then lists browsers.
    send_line(
        &mut w1,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }),
    )
    .await;
    let init1 = recv_line(&mut r1).await;
    assert_eq!(init1["id"], 1);
    send_line(
        &mut w1,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await;

    // Session 1 switches to Chrome (b1); Session 2 stays on latest (Edge, b2).
    send_line(
        &mut w1,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "use_browser", "browser": "chrome" } }
        }),
    )
    .await;
    let use_resp = recv_line(&mut r1).await;
    assert!(use_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("b1 (Chrome 131)"));

    // Session 1 calls network with screenshot: true -> goes to b1 and attaches resized JPEG.
    send_line(
        &mut w1,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "network", "filter": "/api/", "screenshot": true } }
        }),
    )
    .await;
    let net_resp = recv_line(&mut r1).await;
    let content = net_resp["result"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    let text1 = content[0]["text"].as_str().unwrap();
    assert!(text1.contains("filter=/api/"));
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["mimeType"], "image/jpeg");
    let jpeg_bytes = BASE64_STANDARD
        .decode(content[1]["data"].as_str().unwrap())
        .unwrap();
    let decoded = image::load_from_memory(&jpeg_bytes).unwrap();
    assert_eq!(decoded.width(), 1024);

    // Session 2 calls snapshot -> goes to b2 (Edge) with a DIFFERENT session id.
    send_line(
        &mut w2,
        &json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "snapshot" } }
        }),
    )
    .await;
    let snap2 = recv_line(&mut r2).await;
    let snap2_text = snap2["result"]["content"][0]["text"].as_str().unwrap();
    assert!(snap2_text.contains("Edg/131"));
    assert!(!snap2_text.contains(
        text1.split_whitespace().next().unwrap_or("")
    ));

    // Verify PERMISSION_DENIED propagates with isError: true.
    send_line(
        &mut w2,
        &json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "evaluate", "script": "1+1" } }
        }),
    )
    .await;
    let eval_resp = recv_line(&mut r2).await;
    assert_eq!(eval_resp["result"]["isError"], true);
    assert!(eval_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("PERMISSION_DENIED"));

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(3), ws_task).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), pipe_task).await;
}

async fn http_get_json(addr: std::net::SocketAddr, path: &str) -> Value {
    use tokio::io::AsyncReadExt;
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf);
    let (_, body) = text.split_once("\r\n\r\n").unwrap();
    serde_json::from_str(body.trim()).unwrap()
}

#[tokio::test]
async fn concurrent_pipe_requests_disconnect_fast_fail_and_status() {
    let relay = BrowserRelay::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let pipe_name = format!(r"\\.\pipe\browser-mcp-test2-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();

    let shutdown = CancellationToken::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: None,
        allow_any_origin: false,
    };

    let ws_task = tokio::spawn(serve_ws(ws_state, listener, shutdown.clone()));
    let pipe_task = tokio::spawn(serve_named_pipe_on_first_instance(
        relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));

    // Before extension connects: /status reports connected=false, count=0.
    let status0 = http_get_json(addr, "/status").await;
    assert_eq!(status0["connected"], false);
    assert_eq!(status0["count"], 0);

    // Connect a mock extension that simulates a slow wait (350ms) and drops socket on "drop_me".
    let ws_url = format!("ws://{addr}/ws/extension");
    let mut req = ws_url.into_client_request().unwrap();
    req.headers_mut()
        .insert("Origin", "chrome-extension://ext-live".parse().unwrap());
    let (mut ws, _) = connect_async(req).await.unwrap();
    ws.send(Message::Text(
        json!({ "type": "hello", "version": "0.1.0", "agent": "Chrome/132" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    let ext_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let Some(id) = v.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let tool = v.get("tool").and_then(Value::as_str).unwrap_or("");
            let args = v.get("args").cloned().unwrap_or_else(|| json!({}));
            if tool == "browser_wait" && args.get("text").and_then(Value::as_str) == Some("drop_me") {
                let _ = ws.close(None).await;
                break;
            }
            if tool == "browser_wait" {
                tokio::time::sleep(Duration::from_millis(350)).await;
            }
            let _ = ws
                .send(Message::Text(
                    json!({
                        "id": id,
                        "result": { "content": [{ "type": "text", "text": "done" }] }
                    })
                    .to_string()
                    .into(),
                ))
                .await;
        }
    });

    tokio::time::sleep(Duration::from_millis(60)).await;
    let status1 = http_get_json(addr, "/status").await;
    assert_eq!(status1["connected"], true);
    assert_eq!(status1["count"], 1);

    // Send a slow wait + immediate ping on the SAME Named Pipe connection.
    let pipe = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let (r, mut w) = tokio::io::split(pipe);
    let mut r = BufReader::new(r);

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "wait", "text": "slow" } }
        }),
    )
    .await;
    send_line(
        &mut w,
        &json!({ "jsonrpc": "2.0", "id": 101, "method": "ping" }),
    )
    .await;

    // ping (id 101) should arrive BEFORE slow wait (id 100).
    let first = recv_line(&mut r).await;
    let second = recv_line(&mut r).await;
    assert_eq!(first["id"], 101);
    assert_eq!(second["id"], 100);

    // Trigger socket drop mid-call and verify fast failure (< 2s) + /status returns 0.
    let started = std::time::Instant::now();
    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 102,
            "method": "tools/call",
            "params": { "name": "browser", "arguments": { "action": "wait", "text": "drop_me" } }
        }),
    )
    .await;
    let drop_resp = recv_line(&mut r).await;
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(drop_resp["result"]["isError"], true);
    assert!(drop_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("disconnected"));

    let _ = ext_task.await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let status2 = http_get_json(addr, "/status").await;
    assert_eq!(status2["connected"], false);
    assert_eq!(status2["count"], 0);

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(3), ws_task).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), pipe_task).await;
}

#[tokio::test]
async fn named_pipe_ws_gif_recording_produces_valid_animated_gif() {
    let relay = BrowserRelay::new();
    let pipe_name = format!(r"\\.\pipe\browser-rec-test-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let shutdown = CancellationToken::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: None,
        allow_any_origin: false,
    };
    let ws_task = tokio::spawn(serve_ws(ws_state, listener, shutdown.clone()));
    let pipe_task = tokio::spawn(serve_named_pipe_on_first_instance(
        relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));

    let ws_url = format!("ws://{addr}/ws/extension");
    let mut req = ws_url.into_client_request().unwrap();
    req.headers_mut()
        .insert("Origin", "chrome-extension://ext-rec".parse().unwrap());
    let (mut ws, _) = connect_async(req).await.unwrap();
    ws.send(Message::Text(
        json!({ "type": "hello", "version": "0.1.0", "agent": "Edg/131.0" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    let shot_1 = test_png_base64(1200, 700);
    let shot_2_bytes = {
        let img = RgbImage::from_fn(1200, 700, |x, y| {
            image::Rgb([200, (x % 256) as u8, (y % 256) as u8])
        });
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        BASE64_STANDARD.encode(bytes.into_inner())
    };

    let ext_task = tokio::spawn(async move {
        let mut shot_seq = 0usize;
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let Some(id) = v.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let tool = v.get("tool").and_then(Value::as_str).unwrap_or("");
            let result = match tool {
                "browser_screenshot" => {
                    shot_seq += 1;
                    let data = if shot_seq % 2 == 1 { &shot_1 } else { &shot_2_bytes };
                    json!({
                        "content": [
                            { "type": "image", "data": data, "mimeType": "image/png" },
                            { "type": "text", "text": "t1: Demo" }
                        ]
                    })
                }
                _ => json!({
                    "content": [{ "type": "text", "text": format!("ok:{tool}") }]
                }),
            };
            let _ = ws
                .send(Message::Text(
                    json!({ "id": id, "result": result }).to_string().into(),
                ))
                .await;
        }
    });

    tokio::time::sleep(Duration::from_millis(60)).await;
    let pipe = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let (r, mut w) = tokio::io::split(pipe);
    let mut r = BufReader::new(r);

    let out_gif = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("rec-e2e-{}.gif", Uuid::new_v4()));
    let out_gif_str = out_gif.to_string_lossy().to_string();

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": {
                    "action": "record",
                    "op": "start",
                    "mode": "actions",
                    "maxWidth": 480,
                    "outputPath": out_gif_str
                }
            }
        }),
    )
    .await;
    let start_resp = recv_line(&mut r).await;
    assert_eq!(start_resp["result"]["isError"], false);

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": { "action": "click", "x": 300, "y": 200 }
            }
        }),
    )
    .await;
    let click_resp = recv_line(&mut r).await;
    assert!(!click_resp["result"]["isError"].as_bool().unwrap_or(false));

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": { "action": "record", "op": "status" }
            }
        }),
    )
    .await;
    let status_resp = recv_line(&mut r).await;
    assert!(status_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Recording ACTIVE"));

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": { "action": "record", "op": "frame", "x": 150, "y": 100, "delayMs": 500 }
            }
        }),
    )
    .await;
    let frame_resp = recv_line(&mut r).await;
    assert_eq!(frame_resp["result"]["isError"], false);

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": { "action": "record", "op": "stop" }
            }
        }),
    )
    .await;
    let stop_resp = recv_line(&mut r).await;
    assert_eq!(stop_resp["result"]["isError"], false, "stop_resp={stop_resp}");
    assert!(stop_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("GIF recording saved"));

    let raw_bytes = std::fs::read(&out_gif).unwrap();
    assert!(raw_bytes.starts_with(b"GIF89a"));
    let dec = GifDecoder::new(Cursor::new(raw_bytes)).unwrap();
    let decoded_frames = dec.into_frames().collect_frames().unwrap();
    assert!(decoded_frames.len() >= 2, "expected >= 2 GIF frames, got {}", decoded_frames.len());

    let _ = std::fs::remove_file(&out_gif);
    drop(w);
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(3), ext_task).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), ws_task).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), pipe_task).await;
}

#[tokio::test]
async fn named_pipe_ws_canvas_text_and_record_cancel_and_front() {
    let relay = BrowserRelay::new();
    let pipe_name = format!(r"\\.\pipe\browser-ct-rec-{}", Uuid::new_v4());
    let first_pipe = bind_named_pipe(&pipe_name).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let shutdown = CancellationToken::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: None,
        allow_any_origin: false,
    };
    let ws_task = tokio::spawn(serve_ws(ws_state, listener, shutdown.clone()));
    let pipe_task = tokio::spawn(serve_named_pipe_on_first_instance(
        relay.clone(),
        pipe_name.clone(),
        first_pipe,
        shutdown.clone(),
    ));

    let ws_url = format!("ws://{addr}/ws/extension");
    let mut req = ws_url.into_client_request().unwrap();
    req.headers_mut()
        .insert("Origin", "chrome-extension://ext-ct".parse().unwrap());
    let (mut ws, _) = connect_async(req).await.unwrap();
    ws.send(Message::Text(
        json!({ "type": "hello", "version": "0.1.0", "agent": "Edg/132.0" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    let shot_b64 = test_png_base64(800, 500);
    let ext_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let Some(id) = v.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let tool = v.get("tool").and_then(Value::as_str).unwrap_or("");
            let args = v.get("args").cloned().unwrap_or_else(|| json!({}));
            let result = match tool {
                "browser_canvas_text" => json!({
                    "content": [{
                        "type": "text",
                        "text": format!(
                            "mode={} repaint={} selectAll={}",
                            args["mode"].as_str().unwrap_or(""),
                            args["repaint"].as_bool().unwrap_or(false),
                            args["selectAll"].as_bool().unwrap_or(false)
                        )
                    }]
                }),
                "browser_screenshot" => json!({
                    "content": [
                        { "type": "image", "data": shot_b64, "mimeType": "image/png" },
                        { "type": "text", "text": format!("front={}", args["front"].as_bool().unwrap_or(false)) }
                    ]
                }),
                _ => json!({ "content": [{ "type": "text", "text": "ok" }] }),
            };
            let _ = ws
                .send(Message::Text(
                    json!({ "id": id, "result": result }).to_string().into(),
                ))
                .await;
        }
    });

    tokio::time::sleep(Duration::from_millis(60)).await;
    let pipe = connect_named_pipe(&pipe_name, Duration::from_secs(2))
        .await
        .unwrap();
    let (r, mut w) = tokio::io::split(pipe);
    let mut r = BufReader::new(r);

    // 1. canvas_text forwards all options cleanly
    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": {
                    "action": "canvas_text",
                    "mode": "diagram",
                    "repaint": true,
                    "selectAll": false
                }
            }
        }),
    )
    .await;
    let ct_resp = recv_line(&mut r).await;
    assert_eq!(
        ct_resp["result"]["content"][0]["text"],
        "mode=diagram repaint=true selectAll=false"
    );

    // 2. record start (interval + front=true) -> cancel -> status reports inactive
    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": {
                    "action": "record",
                    "op": "start",
                    "mode": "interval",
                    "fps": 10,
                    "front": true
                }
            }
        }),
    )
    .await;
    let rec_start = recv_line(&mut r).await;
    assert_eq!(rec_start["result"]["isError"], false);
    assert!(rec_start["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("mode=interval"));

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": { "action": "record", "op": "cancel" }
            }
        }),
    )
    .await;
    let rec_cancel = recv_line(&mut r).await;
    assert!(rec_cancel["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("cancelled"));

    send_line(
        &mut w,
        &json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "browser",
                "arguments": { "action": "record", "op": "status" }
            }
        }),
    )
    .await;
    let rec_status = recv_line(&mut r).await;
    assert_eq!(
        rec_status["result"]["content"][0]["text"],
        "No active recording in this session."
    );

    drop(w);
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(3), ext_task).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), ws_task).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), pipe_task).await;
}
