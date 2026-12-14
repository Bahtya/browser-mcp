use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use browser_mcp_protocol::{HubToNodeMessage, NodeBrowserInfo, NodeToHubMessage};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

pub struct ExtConn {
    pub browser_id: String,
    pub version: String,
    pub agent: String,
    pub name: String,
    pub ext_node_name: Option<String>,
    pub connected_at_ms: u64,
    tx: mpsc::UnboundedSender<String>,
}

impl ExtConn {
    pub fn info(&self) -> NodeBrowserInfo {
        NodeBrowserInfo {
            browser_id: self.browser_id.clone(),
            name: self.name.clone(),
            version: self.version.clone(),
            agent: self.agent.clone(),
            ext_node_name: self.ext_node_name.clone(),
            connected_at_ms: self.connected_at_ms,
        }
    }

    pub fn send_text(&self, text: String) -> Result<(), String> {
        self.tx
            .send(text)
            .map_err(|_| "browser WebSocket channel closed".to_string())
    }
}

struct PendingExtCall {
    browser_id: String,
    tx: oneshot::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct NodeRelayState {
    next_browser_id: u64,
    next_local_call_id: u64,
    conns: Vec<Arc<ExtConn>>,
    hub_tx: Option<mpsc::UnboundedSender<String>>,
    pending: HashMap<String, PendingExtCall>,
}

pub struct NodeRelay {
    node_name: String,
    ws_addr: String,
    port: u16,
    state: Mutex<NodeRelayState>,
}

impl NodeRelay {
    pub fn new(node_name: String, ws_addr: String, port: u16) -> Arc<Self> {
        Arc::new(Self {
            node_name,
            ws_addr,
            port,
            state: Mutex::new(NodeRelayState::default()),
        })
    }

    pub fn node_name(&self) -> &str {
        &self.node_name
    }

    pub fn ws_addr(&self) -> &str {
        &self.ws_addr
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn browsers_snapshot(&self) -> Vec<NodeBrowserInfo> {
        let st = self.state.lock().unwrap();
        st.conns.iter().map(|c| c.info()).collect()
    }

    pub fn status_snapshot(&self) -> Value {
        let st = self.state.lock().unwrap();
        let browsers: Vec<NodeBrowserInfo> = st.conns.iter().map(|c| c.info()).collect();
        json!({
            "nodeName": self.node_name,
            "wsUrl": format!("ws://{}", self.ws_addr),
            "port": self.port,
            "hubConnected": st.hub_tx.is_some(),
            "connected": !browsers.is_empty(),
            "count": browsers.len(),
            "browsers": browsers,
        })
    }

    pub fn hello_payload(&self) -> NodeToHubMessage {
        NodeToHubMessage::NodeHello {
            node_name: self.node_name.clone(),
            ws_addr: self.ws_addr.clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            browsers: self.browsers_snapshot(),
        }
    }

    fn send_hub_locked(st: &NodeRelayState, msg: &NodeToHubMessage) {
        if let Some(tx) = &st.hub_tx {
            if let Ok(line) = serde_json::to_string(msg) {
                let _ = tx.send(line);
            }
        }
    }

    pub fn send_hub_message(&self, msg: &NodeToHubMessage) {
        let st = self.state.lock().unwrap();
        Self::send_hub_locked(&st, msg);
    }

    pub fn set_hub_sender(&self, hub_tx: Option<mpsc::UnboundedSender<String>>) {
        let hub_connected = hub_tx.is_some();
        let conns = {
            let mut st = self.state.lock().unwrap();
            st.hub_tx = hub_tx;
            st.conns.clone()
        };
        let payload = json!({
            "type": "hub_status",
            "hubConnected": hub_connected,
        })
        .to_string();
        for conn in conns {
            let _ = conn.send_text(payload.clone());
        }
    }

    pub fn add_ext_conn(
        &self,
        version: String,
        agent: String,
        ext_node_name: Option<String>,
        tx: mpsc::UnboundedSender<String>,
    ) -> Arc<ExtConn> {
        let clean_ext_name = ext_node_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let (conn, hub_connected) = {
            let mut st = self.state.lock().unwrap();
            st.next_browser_id += 1;
            let browser_id = format!("b{}", st.next_browser_id);
            let name = parse_browser_name(&agent);
            let connected_at_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let conn = Arc::new(ExtConn {
                browser_id,
                version,
                agent,
                name,
                ext_node_name: clean_ext_name.clone(),
                connected_at_ms,
                tx,
            });
            st.conns.push(conn.clone());
            let browsers: Vec<NodeBrowserInfo> = st.conns.iter().map(|c| c.info()).collect();
            Self::send_hub_locked(&st, &NodeToHubMessage::BrowsersUpdate { browsers });
            (conn, st.hub_tx.is_some())
        };

        let welcome = json!({
            "type": "welcome",
            "nodeName": self.node_name,
            "effectiveNodeName": clean_ext_name.as_deref().unwrap_or(&self.node_name),
            "wsAddr": self.ws_addr,
            "port": self.port,
            "hubConnected": hub_connected,
        })
        .to_string();
        let _ = conn.send_text(welcome);
        conn
    }

    pub fn remove_ext_conn(&self, browser_id: &str) {
        let orphaned = {
            let mut st = self.state.lock().unwrap();
            st.conns.retain(|c| c.browser_id != browser_id);
            let browsers: Vec<NodeBrowserInfo> = st.conns.iter().map(|c| c.info()).collect();
            Self::send_hub_locked(&st, &NodeToHubMessage::BrowsersUpdate { browsers });
            let ids: Vec<String> = st
                .pending
                .iter()
                .filter(|(_, call)| call.browser_id == browser_id)
                .map(|(id, _)| id.clone())
                .collect();
            let mut removed = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(call) = st.pending.remove(&id) {
                    removed.push(call.tx);
                }
            }
            removed
        };
        for tx in orphaned {
            let _ = tx.send(Err(
                "Browser extension disconnected while call was in flight".to_string(),
            ));
        }
    }

    pub fn resolve_ext_answer(&self, local_id: &str, result: Value) {
        let call = {
            let mut st = self.state.lock().unwrap();
            st.pending.remove(local_id)
        };
        if let Some(call) = call {
            let _ = call.tx.send(Ok(result));
        }
    }

    pub async fn call_local_browser(
        &self,
        browser_id: &str,
        session_id: &str,
        tool: &str,
        args: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (conn, local_id, rx) = {
            let mut st = self.state.lock().unwrap();
            let conn = if browser_id.trim().is_empty() {
                st.conns.last().cloned()
            } else {
                st.conns.iter().find(|c| c.browser_id == browser_id).cloned()
            }
            .ok_or_else(no_browser_message)?;

            st.next_local_call_id += 1;
            let local_id = st.next_local_call_id.to_string();
            let (tx, rx) = oneshot::channel();
            st.pending.insert(
                local_id.clone(),
                PendingExtCall {
                    browser_id: conn.browser_id.clone(),
                    tx,
                },
            );
            (conn, local_id, rx)
        };

        let normalized_args = if args.is_null() { json!({}) } else { args };
        let payload = json!({
            "id": local_id,
            "session": session_id,
            "tool": tool,
            "args": normalized_args,
        });

        if let Err(err) = conn.send_text(payload.to_string()) {
            let mut st = self.state.lock().unwrap();
            st.pending.remove(&local_id);
            return Err(format!("couldn't reach Browser extension: {err}"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Browser extension dropped the pending call".to_string()),
            Err(_) => {
                let mut st = self.state.lock().unwrap();
                st.pending.remove(&local_id);
                Err(format!(
                    "WAIT_TIMEOUT: Browser extension did not answer within {}s; the page or a user approval prompt may still be pending",
                    timeout.as_secs()
                ))
            }
        }
    }

    pub fn dispatch_hub_message(self: &Arc<Self>, msg: HubToNodeMessage) {
        match msg {
            HubToNodeMessage::Welcome {
                hub_version,
                node_id,
            } => {
                eprintln!(
                    "[browser-mcp-node] Connected to MCP client hub v{hub_version} as {node_id} (nodeName={})",
                    self.node_name
                );
            }
            HubToNodeMessage::ToolCall {
                id,
                session,
                browser_id,
                tool,
                args,
            } => {
                let relay = self.clone();
                tokio::spawn(async move {
                    let result = match relay
                        .call_local_browser(
                            &browser_id,
                            &session,
                            &tool,
                            args,
                            Duration::from_secs(125),
                        )
                        .await
                    {
                        Ok(val) => val,
                        Err(err) => json!({
                            "content": [{ "type": "text", "text": err }],
                            "isError": true,
                        }),
                    };
                    relay.send_hub_message(&NodeToHubMessage::ToolResult { id, result });
                });
            }
            HubToNodeMessage::SessionClosed { session } => {
                let conns = self.state.lock().unwrap().conns.clone();
                let payload = json!({
                    "type": "session_closed",
                    "session": session,
                })
                .to_string();
                for conn in conns {
                    let _ = conn.send_text(payload.clone());
                }
            }
            HubToNodeMessage::SessionsSync { active } => {
                let conns = self.state.lock().unwrap().conns.clone();
                let payload = json!({
                    "type": "sessions_sync",
                    "active": active,
                })
                .to_string();
                for conn in conns {
                    let _ = conn.send_text(payload.clone());
                }
            }
            HubToNodeMessage::Ping => {
                self.send_hub_message(&NodeToHubMessage::Pong);
            }
        }
    }
}

pub fn no_browser_message() -> String {
    "Browser MCP extension is not connected to this node. Load extension/ in Chrome or Edge (chrome://extensions -> Load unpacked).".to_string()
}

pub fn parse_browser_name(ua: &str) -> String {
    for (token, label) in [
        ("Edg/", "Edge"),
        ("OPR/", "Opera"),
        ("Vivaldi/", "Vivaldi"),
        ("YaBrowser/", "Yandex"),
        ("Chrome/", "Chrome"),
    ] {
        if let Some(idx) = ua.find(token) {
            let rest = &ua[idx + token.len()..];
            let major = rest.split(['.', ' ']).next().unwrap_or("");
            if major.is_empty() {
                return label.to_string();
            }
            return format!("{label} {major}");
        }
    }
    "Chromium browser".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chromium_user_agents() {
        assert_eq!(
            parse_browser_name("Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"),
            "Edge 131"
        );
        assert_eq!(
            parse_browser_name("Mozilla/5.0 Chrome/132.0.0.0 Safari/537.36"),
            "Chrome 132"
        );
        assert_eq!(parse_browser_name("CustomAgent/1.0"), "Chromium browser");
    }

    #[test]
    fn extension_connect_sends_welcome_and_updates_hub() {
        let relay = NodeRelay::new("office".into(), "127.0.0.1:19225".into(), 19225);
        let (hub_tx, mut hub_rx) = mpsc::unbounded_channel();
        relay.set_hub_sender(Some(hub_tx));

        let (ext_tx, mut ext_rx) = mpsc::unbounded_channel();
        let conn = relay.add_ext_conn(
            "0.2.0".into(),
            "Mozilla/5.0 Edg/131.0.0.0".into(),
            Some("edge-work".into()),
            ext_tx,
        );
        assert_eq!(conn.browser_id, "b1");

        let welcome: Value = serde_json::from_str(&ext_rx.try_recv().unwrap()).unwrap();
        assert_eq!(welcome["type"], "welcome");
        assert_eq!(welcome["nodeName"], "office");
        assert_eq!(welcome["effectiveNodeName"], "edge-work");
        assert_eq!(welcome["port"], 19225);
        assert_eq!(welcome["hubConnected"], true);

        let update: NodeToHubMessage = serde_json::from_str(&hub_rx.try_recv().unwrap()).unwrap();
        match update {
            NodeToHubMessage::BrowsersUpdate { browsers } => {
                assert_eq!(browsers.len(), 1);
                assert_eq!(browsers[0].ext_node_name.as_deref(), Some("edge-work"));
            }
            other => panic!("unexpected: {other:?}"),
        }

        let snap = relay.status_snapshot();
        assert_eq!(snap["nodeName"], "office");
        assert_eq!(snap["hubConnected"], true);
        assert_eq!(snap["count"], 1);
    }

    #[tokio::test]
    async fn hub_tool_call_routes_to_extension_and_disconnect_fast_fails() {
        let relay = NodeRelay::new("lab".into(), "127.0.0.1:19226".into(), 19226);
        let (hub_tx, mut hub_rx) = mpsc::unbounded_channel();
        relay.set_hub_sender(Some(hub_tx));

        let (ext_tx, mut ext_rx) = mpsc::unbounded_channel();
        let conn = relay.add_ext_conn("0.2.0".into(), "Chrome/131".into(), None, ext_tx);
        let _ = ext_rx.try_recv(); // drain welcome
        let _ = hub_rx.try_recv(); // drain BrowsersUpdate

        let relay_bg = relay.clone();
        let bid = conn.browser_id.clone();
        tokio::spawn(async move {
            while let Some(raw) = ext_rx.recv().await {
                let v: Value = serde_json::from_str(&raw).unwrap();
                if let Some(local_id) = v.get("id").and_then(Value::as_str) {
                    assert_eq!(v["tool"], "browser_snapshot");
                    relay_bg.resolve_ext_answer(
                        local_id,
                        json!({ "content": [{ "type": "text", "text": "ok" }] }),
                    );
                    break;
                }
            }
        });

        relay.dispatch_hub_message(HubToNodeMessage::ToolCall {
            id: "hub-1".into(),
            session: "mcp-stdio".into(),
            browser_id: bid.clone(),
            tool: "browser_snapshot".into(),
            args: json!({}),
        });

        let msg_raw = tokio::time::timeout(Duration::from_secs(2), hub_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let msg: NodeToHubMessage = serde_json::from_str(&msg_raw).unwrap();
        match msg {
            NodeToHubMessage::ToolResult { id, result } => {
                assert_eq!(id, "hub-1");
                assert_eq!(result["content"][0]["text"], "ok");
            }
            other => panic!("unexpected: {other:?}"),
        }

        // Disconnect fast-fails direct call_local_browser
        let (ext_tx2, mut ext_rx2) = mpsc::unbounded_channel();
        let conn2 = relay.add_ext_conn("0.2.0".into(), "Chrome/131".into(), None, ext_tx2);
        let bid2 = conn2.browser_id.clone();
        let relay_bg2 = relay.clone();
        tokio::spawn(async move {
            let _ = ext_rx2.recv().await; // welcome
            let _ = ext_rx2.recv().await; // call
            tokio::time::sleep(Duration::from_millis(20)).await;
            relay_bg2.remove_ext_conn(&bid2);
        });
        let started = std::time::Instant::now();
        let err = relay
            .call_local_browser(&conn2.browser_id, "s1", "browser_snapshot", json!({}), Duration::from_secs(30))
            .await
            .unwrap_err();
        assert!(err.contains("disconnected"), "err={err}");
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
