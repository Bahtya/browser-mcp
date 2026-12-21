use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use browser_mcp_protocol::validate_node_name;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::recorder::RecordingManager;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: String,
    pub node_name: String,
    pub name: String,
    pub version: String,
    pub agent: String,
    pub connected_at_ms: u64,
}

pub struct ExtNodeConn {
    pub id: String,
    pub node_name: String,
    pub name: String,
    pub version: String,
    pub agent: String,
    pub connected_at_ms: u64,
    tx: mpsc::UnboundedSender<String>,
}

impl ExtNodeConn {
    pub fn info(&self) -> NodeInfo {
        NodeInfo {
            id: self.id.clone(),
            node_name: self.node_name.clone(),
            name: self.name.clone(),
            version: self.version.clone(),
            agent: self.agent.clone(),
            connected_at_ms: self.connected_at_ms,
        }
    }

    pub fn send_text(&self, text: String) -> Result<(), String> {
        self.tx
            .send(text)
            .map_err(|_| format!("browser extension node {} channel closed", self.id))
    }
}

struct PendingCall {
    node_id: String,
    tx: oneshot::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct RelayState {
    next_node_id: u64,
    next_call_id: u64,
    nodes: Vec<Arc<ExtNodeConn>>,
    chosen: HashMap<String, String>,
    active_sessions: HashSet<String>,
    pending: HashMap<String, PendingCall>,
}

#[derive(Default)]
pub struct BrowserRelay {
    state: Mutex<RelayState>,
    recorder: RecordingManager,
}

impl BrowserRelay {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn recorder(&self) -> &RecordingManager {
        &self.recorder
    }

    pub fn add_conn(
        &self,
        version: String,
        agent: String,
        ext_node_name: Option<String>,
        tx: mpsc::UnboundedSender<String>,
    ) -> Arc<ExtNodeConn> {
        let (conn, active) = {
            let mut st = self.state.lock().unwrap();
            st.next_node_id += 1;
            let seq = st.next_node_id;
            let id = format!("n{seq}");
            let name = parse_browser_name(&agent);
            let node_name = ext_node_name
                .as_deref()
                .and_then(|raw| validate_node_name(raw).ok())
                .unwrap_or_else(|| format!("{}-{seq}", browser_slug(&name)));
            let connected_at_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let conn = Arc::new(ExtNodeConn {
                id,
                node_name,
                name,
                version,
                agent,
                connected_at_ms,
                tx,
            });
            st.nodes.push(conn.clone());
            let mut active: Vec<String> = st.active_sessions.iter().cloned().collect();
            active.sort();
            (conn, active)
        };

        let welcome = json!({
            "type": "welcome",
            "nodeId": conn.id,
            "nodeName": conn.node_name,
            "serverVersion": env!("CARGO_PKG_VERSION"),
        })
        .to_string();
        let _ = conn.send_text(welcome);

        let sync = json!({
            "type": "sessions_sync",
            "active": active,
        })
        .to_string();
        let _ = conn.send_text(sync);

        conn
    }

    pub fn remove_conn(&self, node_id: &str) {
        let orphaned = {
            let mut st = self.state.lock().unwrap();
            st.nodes.retain(|c| c.id != node_id);
            st.chosen.retain(|_, chosen_id| chosen_id != node_id);
            let ids: Vec<String> = st
                .pending
                .iter()
                .filter(|(_, call)| call.node_id == node_id)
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
            let _ = tx.send(Err(format!(
                "Browser extension node {node_id} disconnected while call was in flight"
            )));
        }
    }

    pub fn node_count(&self) -> usize {
        self.state.lock().unwrap().nodes.len()
    }

    pub fn browser_count(&self) -> usize {
        self.node_count()
    }

    pub fn register_session(&self, session_id: &str) {
        let mut st = self.state.lock().unwrap();
        st.active_sessions.insert(session_id.to_string());
    }

    pub fn active_sessions(&self) -> Vec<String> {
        let st = self.state.lock().unwrap();
        let mut sessions: Vec<String> = st.active_sessions.iter().cloned().collect();
        sessions.sort();
        sessions
    }

    pub fn cleanup_session(&self, session_id: &str) {
        self.recorder.cancel(session_id);
        let nodes = {
            let mut st = self.state.lock().unwrap();
            st.active_sessions.remove(session_id);
            st.chosen.remove(session_id);
            st.nodes.clone()
        };
        let msg = json!({
            "type": "session_closed",
            "session": session_id,
        })
        .to_string();
        for conn in nodes {
            let _ = conn.send_text(msg.clone());
        }
    }

    pub fn resolve_answer(&self, id: &str, result: Value) {
        let call = {
            let mut st = self.state.lock().unwrap();
            st.pending.remove(id)
        };
        if let Some(call) = call {
            let _ = call.tx.send(Ok(result));
        }
    }

    fn match_node_in_state(st: &RelayState, which: &str) -> Result<Arc<ExtNodeConn>, String> {
        if st.nodes.is_empty() {
            return Err(no_browser_message());
        }
        let needle = which.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return Err(
                "BAD_ARGS: node selector cannot be empty; use the nodes action to list connected browser nodes"
                    .to_string(),
            );
        }

        let finish = |matches: Vec<Arc<ExtNodeConn>>| -> Option<Result<Arc<ExtNodeConn>, String>> {
            match matches.len() {
                0 => None,
                1 => Some(Ok(matches.into_iter().next().unwrap())),
                n => {
                    let choices = matches
                        .iter()
                        .map(|c| format!("{} [{}] {}", c.id, c.node_name, c.name))
                        .collect::<Vec<_>>()
                        .join(", ");
                    Some(Err(format!(
                        "AMBIGUOUS: {n} connected browser nodes match {which:?}: {choices}; pick one by node id (e.g. n1)"
                    )))
                }
            }
        };

        // 1. Exact node id (n1, n2, ...)
        if let Some(res) = finish(
            st.nodes
                .iter()
                .filter(|c| c.id.eq_ignore_ascii_case(&needle))
                .cloned()
                .collect(),
        ) {
            return res;
        }
        // 2. Exact extension nodeName
        if let Some(res) = finish(
            st.nodes
                .iter()
                .filter(|c| c.node_name.eq_ignore_ascii_case(&needle))
                .cloned()
                .collect(),
        ) {
            return res;
        }
        // 3. Substring match on node_name or browser name
        if let Some(res) = finish(
            st.nodes
                .iter()
                .filter(|c| {
                    c.node_name.to_ascii_lowercase().contains(&needle)
                        || c.name.to_ascii_lowercase().contains(&needle)
                })
                .cloned()
                .collect(),
        ) {
            return res;
        }

        Err(format!(
            "BAD_ARGS: no connected browser node matches {which:?}; use the nodes action to list connected nodes"
        ))
    }

    pub fn match_node(&self, which: &str) -> Result<NodeInfo, String> {
        let st = self.state.lock().unwrap();
        Self::match_node_in_state(&st, which).map(|c| c.info())
    }

    pub fn for_session(&self, session_id: &str) -> Option<NodeInfo> {
        let st = self.state.lock().unwrap();
        if let Some(chosen_id) = st.chosen.get(session_id) {
            if let Some(c) = st.nodes.iter().find(|c| &c.id == chosen_id) {
                return Some(c.info());
            }
        }
        st.nodes.last().map(|c| c.info())
    }

    pub fn choose_browser(&self, session_id: &str, which: &str) -> Result<NodeInfo, String> {
        let mut st = self.state.lock().unwrap();
        let picked = Self::match_node_in_state(&st, which)?;
        st.chosen.insert(session_id.to_string(), picked.id.clone());
        Ok(picked.info())
    }

    pub fn list_nodes(&self, session_id: &str) -> String {
        let st = self.state.lock().unwrap();
        if st.nodes.is_empty() {
            return no_browser_message();
        }
        let active_id = st
            .chosen
            .get(session_id)
            .and_then(|id| st.nodes.iter().find(|c| &c.id == id))
            .or_else(|| st.nodes.last())
            .map(|c| c.id.as_str());

        let mut lines = Vec::with_capacity(st.nodes.len() + 1);
        lines.push(format!(
            "{} browser node(s) connected (* is active target for this session):",
            st.nodes.len()
        ));
        for c in &st.nodes {
            let mark = if Some(c.id.as_str()) == active_id {
                "*"
            } else {
                " "
            };
            lines.push(format!(
                "{mark} {} [name={}] {} (ext v{})",
                c.id, c.node_name, c.name, c.version
            ));
        }
        lines.join("\n")
    }

    pub fn list_browsers(&self, session_id: &str) -> String {
        self.list_nodes(session_id)
    }

    pub fn status_snapshot(&self) -> Value {
        let st = self.state.lock().unwrap();
        let nodes: Vec<NodeInfo> = st.nodes.iter().map(|c| c.info()).collect();
        json!({
            "connected": !nodes.is_empty(),
            "count": nodes.len(),
            "activeSessions": st.active_sessions.len(),
            "nodes": nodes,
            "browsers": nodes,
        })
    }

    pub async fn call(
        &self,
        session_id: &str,
        tool: &str,
        args: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.call_with_node(session_id, None, tool, args, timeout)
            .await
    }

    pub async fn call_with_node(
        &self,
        session_id: &str,
        node_override: Option<&str>,
        tool: &str,
        args: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (conn, req_id, rx) = {
            let mut st = self.state.lock().unwrap();
            let conn = match node_override.map(str::trim).filter(|s| !s.is_empty()) {
                Some(selector) => Self::match_node_in_state(&st, selector)?,
                None => st
                    .chosen
                    .get(session_id)
                    .and_then(|id| st.nodes.iter().find(|c| &c.id == id).cloned())
                    .or_else(|| st.nodes.last().cloned())
                    .ok_or_else(no_browser_message)?,
            };

            st.next_call_id += 1;
            let req_id = st.next_call_id.to_string();
            let (tx, rx) = oneshot::channel();
            st.pending.insert(
                req_id.clone(),
                PendingCall {
                    node_id: conn.id.clone(),
                    tx,
                },
            );
            (conn, req_id, rx)
        };

        let normalized_args = if args.is_null() { json!({}) } else { args };
        let payload = json!({
            "id": req_id,
            "session": session_id,
            "tool": tool,
            "args": normalized_args,
        });

        if let Err(err) = conn.send_text(payload.to_string()) {
            let mut st = self.state.lock().unwrap();
            st.pending.remove(&req_id);
            return Err(format!(
                "couldn't reach Browser extension node {} ({}): {err}",
                conn.id, conn.node_name
            ));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Browser extension dropped the pending call".to_string()),
            Err(_) => {
                let mut st = self.state.lock().unwrap();
                st.pending.remove(&req_id);
                Err(format!(
                    "WAIT_TIMEOUT: Browser extension node {} ({}) did not answer within {}s; the page or a user approval prompt may still be pending",
                    conn.id,
                    conn.node_name,
                    timeout.as_secs()
                ))
            }
        }
    }
}

pub fn no_browser_message() -> String {
    "Browser MCP extension is not connected. Load extension/ in Chrome or Edge (chrome://extensions -> Load unpacked) and verify the server address in the extension popup."
        .to_string()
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

fn browser_slug(browser_name: &str) -> String {
    let first = browser_name.split_whitespace().next().unwrap_or("browser");
    let slug: String = first
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if slug.is_empty() {
        "browser".to_string()
    } else {
        slug
    }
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
    fn manages_multiple_extension_nodes_and_selectors() {
        let relay = BrowserRelay::new();
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (tx2, mut rx2) = mpsc::unbounded_channel();

        let n1 = relay.add_conn("0.3.0".into(), "Edg/159.0".into(), Some("office".into()), tx1);
        let n2 = relay.add_conn("0.3.0".into(), "Chrome/132.0".into(), None, tx2);

        assert_eq!(n1.id, "n1");
        assert_eq!(n1.node_name, "office");
        assert_eq!(n2.id, "n2");
        assert_eq!(n2.node_name, "chrome-2");

        let w1: Value = serde_json::from_str(&rx1.try_recv().unwrap()).unwrap();
        assert_eq!(w1["type"], "welcome");
        assert_eq!(w1["nodeId"], "n1");
        assert_eq!(w1["nodeName"], "office");
        let _ = rx1.try_recv().unwrap(); // sessions_sync
        let _ = rx2.try_recv().unwrap(); // welcome
        let _ = rx2.try_recv().unwrap(); // sessions_sync

        assert_eq!(relay.for_session("s1").unwrap().id, "n2");
        assert_eq!(relay.choose_browser("s1", "office").unwrap().id, "n1");
        assert_eq!(relay.for_session("s1").unwrap().id, "n1");
        assert_eq!(relay.match_node("chrome").unwrap().id, "n2");

        let list = relay.list_nodes("s1");
        assert!(list.contains("* n1 [name=office] Edge 159 (ext v0.3.0)"), "list={list}");
        assert!(list.contains("  n2 [name=chrome-2] Chrome 132 (ext v0.3.0)"), "list={list}");

        relay.remove_conn("n1");
        assert_eq!(relay.for_session("s1").unwrap().id, "n2");
    }

    #[test]
    fn detects_ambiguous_node_names() {
        let relay = BrowserRelay::new();
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (tx2, _rx2) = mpsc::unbounded_channel();
        relay.add_conn("0.3.0".into(), "Edg/159".into(), Some("shared".into()), tx1);
        relay.add_conn("0.3.0".into(), "Edg/160".into(), Some("shared".into()), tx2);

        let err = relay.match_node("shared").unwrap_err();
        assert!(err.starts_with("AMBIGUOUS:"), "err={err}");
    }

    #[test]
    fn register_and_cleanup_session_notifies_all_extensions() {
        let relay = BrowserRelay::new();
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (tx2, mut rx2) = mpsc::unbounded_channel();

        relay.register_session("pipe-1");
        relay.add_conn("0.3.0".into(), "Chrome/131".into(), Some("a".into()), tx1);
        relay.add_conn("0.3.0".into(), "Edg/159".into(), Some("b".into()), tx2);

        for rx in [&mut rx1, &mut rx2] {
            let _ = rx.try_recv().unwrap(); // welcome
            let sync: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            assert_eq!(sync["type"], "sessions_sync");
            assert_eq!(sync["active"], json!(["pipe-1"]));
        }

        relay.cleanup_session("pipe-1");
        assert!(relay.active_sessions().is_empty());

        for rx in [&mut rx1, &mut rx2] {
            let closed: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            assert_eq!(closed["type"], "session_closed");
            assert_eq!(closed["session"], "pipe-1");
        }
    }

    #[tokio::test]
    async fn disconnect_fails_pending_call_immediately() {
        let relay = BrowserRelay::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let conn = relay.add_conn("0.3.0".into(), "Chrome/131".into(), Some("office".into()), tx);
        let node_id = conn.id.clone();

        let relay_bg = relay.clone();
        tokio::spawn(async move {
            while let Some(raw) = rx.recv().await {
                let v: Value = serde_json::from_str(&raw).unwrap();
                if v.get("id").is_some() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    relay_bg.remove_conn(&node_id);
                    break;
                }
            }
        });

        let started = std::time::Instant::now();
        let err = relay
            .call("s1", "browser_snapshot", json!({}), Duration::from_secs(30))
            .await
            .unwrap_err();
        assert!(err.contains("disconnected"), "unexpected error: {err}");
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
