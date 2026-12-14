use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use browser_mcp_protocol::{HTTP_STATUS_PATH, WS_EXTENSION_PATH};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::node_relay::NodeRelay;

pub const MAX_WS_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone)]
pub struct WsServerState {
    pub relay: Arc<NodeRelay>,
    pub token: Option<String>,
    pub allow_any_origin: bool,
}

pub fn build_router(state: WsServerState) -> Router {
    Router::new()
        .route(WS_EXTENSION_PATH, get(ws_extension_handler))
        .route(
            HTTP_STATUS_PATH,
            get(status_handler).options(status_options_handler),
        )
        .with_state(state)
}

pub async fn serve_ws(
    state: WsServerState,
    listener: TcpListener,
    shutdown: CancellationToken,
) -> std::io::Result<()> {
    let app = build_router(state).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown.cancelled().await;
        })
        .await
}

async fn status_options_handler() -> Response {
    (
        StatusCode::NO_CONTENT,
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "Authorization"),
            (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS"),
        ],
    )
        .into_response()
}

async fn status_handler(
    State(state): State<WsServerState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !addr.ip().is_loopback() && !authorized(&state.token, &headers, None) {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }
    (
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "Authorization"),
        ],
        Json(state.relay.status_snapshot()),
    )
        .into_response()
}

async fn ws_extension_handler(
    ws: WebSocketUpgrade,
    State(state): State<WsServerState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if !origin_allowed(&headers, state.allow_any_origin) {
        return (
            StatusCode::FORBIDDEN,
            "Origin must be chrome-extension://...",
        )
            .into_response();
    }

    let query_token = query
        .get("token")
        .or_else(|| query.get("key"))
        .map(String::as_str);

    if !authorized(&state.token, &headers, query_token) {
        return (StatusCode::UNAUTHORIZED, "Invalid or missing gateway token").into_response();
    }

    if !addr.ip().is_loopback() && state.token.as_deref().unwrap_or("").is_empty() {
        return (
            StatusCode::FORBIDDEN,
            "Non-loopback connections require a gateway token",
        )
            .into_response();
    }

    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| handle_extension_socket(socket, state.relay))
}

fn origin_allowed(headers: &HeaderMap, allow_any_origin: bool) -> bool {
    if allow_any_origin {
        return true;
    }
    let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let lower = origin.to_ascii_lowercase();
    lower.starts_with("chrome-extension://") || lower.starts_with("extension://")
}

fn authorized(expected: &Option<String>, headers: &HeaderMap, query_token: Option<&str>) -> bool {
    let Some(secret) = expected.as_deref().filter(|s| !s.is_empty()) else {
        return true;
    };
    if let Some(q) = query_token {
        if q == secret {
            return true;
        }
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        if let Some(bearer) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            if bearer.trim() == secret {
                return true;
            }
        }
    }
    false
}

async fn handle_extension_socket(socket: WebSocket, relay: Arc<NodeRelay>) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                break;
            }
        }
    });

    let mut conn_id: Option<String> = None;

    while let Some(Ok(msg)) = ws_rx.next().await {
        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => continue,
        };

        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };

        match v.get("type").and_then(Value::as_str) {
            Some("hello") => {
                let version = v
                    .get("version")
                    .and_then(Value::as_str)
                    .unwrap_or("0.0.0")
                    .to_string();
                let agent = v
                    .get("agent")
                    .and_then(Value::as_str)
                    .unwrap_or("Chromium")
                    .to_string();
                let ext_node_name = v
                    .get("nodeName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if conn_id.is_none() {
                    let conn = relay.add_ext_conn(version.clone(), agent, ext_node_name, tx.clone());
                    eprintln!(
                        "[browser-mcp-node] browser {} ({}) connected on {}, ext v{}",
                        conn.browser_id, conn.name, relay.ws_addr(), version
                    );
                    conn_id = Some(conn.browser_id.clone());
                }
            }
            Some("ping") => {
                let _ = tx.send(json!({ "type": "pong" }).to_string());
            }
            _ => {
                if let Some(id) = v.get("id").and_then(Value::as_str) {
                    let result = v.get("result").cloned().unwrap_or(Value::Null);
                    relay.resolve_ext_answer(id, result);
                }
            }
        }
    }

    if let Some(id) = conn_id {
        relay.remove_ext_conn(&id);
        eprintln!("[browser-mcp-node] browser {id} disconnected");
    }
    writer.abort();
}

pub fn is_loopback_listen_addr(listen: &str) -> bool {
    if let Ok(addr) = listen.parse::<SocketAddr>() {
        return addr.ip().is_loopback();
    }
    let host = listen.split(':').next().unwrap_or("");
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_loopback_listen_addresses() {
        assert!(is_loopback_listen_addr("127.0.0.1:19225"));
        assert!(is_loopback_listen_addr("[::1]:19225"));
        assert!(is_loopback_listen_addr("localhost:19225"));
        assert!(!is_loopback_listen_addr("0.0.0.0:19225"));
        assert!(!is_loopback_listen_addr("192.168.1.10:19225"));
    }

    #[test]
    fn validates_origin_and_token() {
        let mut headers = HeaderMap::new();
        assert!(!origin_allowed(&headers, false));
        assert!(origin_allowed(&headers, true));
        headers.insert("origin", "https://evil.example".parse().unwrap());
        assert!(!origin_allowed(&headers, false));
        headers.insert("origin", "chrome-extension://abcdef".parse().unwrap());
        assert!(origin_allowed(&headers, false));

        let secret = Some("tok123".to_string());
        assert!(!authorized(&secret, &headers, None));
        assert!(authorized(&secret, &headers, Some("tok123")));
        headers.insert("authorization", "Bearer tok123".parse().unwrap());
        assert!(authorized(&secret, &headers, None));
    }
}
