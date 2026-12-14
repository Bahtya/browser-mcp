use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use browser_mcp_protocol::{HubToNodeMessage, NodeBrowserInfo};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::recorder::RecordingManager;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TargetInfo {
    pub target_id: String,
    pub node_id: String,
    pub node_name: String,
    pub ws_addr: String,
    pub browser_id: String,
    pub browser_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ext_node_name: Option<String>,
    pub ext_version: String,
    pub connected_at_ms: u64,
}

pub struct NodeConn {
    pub id: String,
    pub node_name: String,
    pub ws_addr: String,
    pub version: String,
    pub connected_at_ms: u64,
    tx: mpsc::UnboundedSender<String>,
}

impl NodeConn {
    pub fn send_message(&self, msg: &HubToNodeMessage) -> Result<(), String> {
        let text = serde_json::to_string(msg)
            .map_err(|e| format!("failed to serialize hub message: {e}"))?;
        self.tx
            .send(text)
            .map_err(|_| format!("Browser MCP node {} channel closed", self.id))
    }
}

struct NodeEntry {
    conn: Arc<NodeConn>,
    browsers: Vec<NodeBrowserInfo>,
}

struct PendingCall {
    node_id: String,
    tx: oneshot::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct RelayState {
    next_node_id: u64,
    next_call_id: u64,
    nodes: Vec<NodeEntry>,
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

    pub fn add_node(
        &self,
        node_name: String,
        ws_addr: String,
        version: String,
        browsers: Vec<NodeBrowserInfo>,
        tx: mpsc::UnboundedSender<String>,
    ) -> Arc<NodeConn> {
        let (conn, active) = {
            let mut st = self.state.lock().unwrap();
            st.next_node_id += 1;
            let id = format!("n{}", st.next_node_id);
            let connected_at_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let conn = Arc::new(NodeConn {
                id,
                node_name,
                ws_addr,
                version,
                connected_at_ms,
                tx,
            });
            st.nodes.push(NodeEntry {
                conn: conn.clone(),
                browsers,
            });
            let mut active: Vec<String> = st.active_sessions.iter().cloned().collect();
            active.sort();
            (conn, active)
        };

        let _ = conn.send_message(&HubToNodeMessage::Welcome {
            hub_version: env!("CARGO_PKG_VERSION").to_string(),
            node_id: conn.id.clone(),
        });
        let _ = conn.send_message(&HubToNodeMessage::SessionsSync { active });
        conn
    }

    pub fn update_node_browsers(&self, node_id: &str, browsers: Vec<NodeBrowserInfo>) {
        let mut st = self.state.lock().unwrap();
        let prefix = format!("{node_id}:");
        let valid_targets: HashSet<String> = browsers
            .iter()
            .map(|b| format!("{prefix}{}", b.browser_id))
            .collect();
        if let Some(entry) = st.nodes.iter_mut().find(|n| n.conn.id == node_id) {
            entry.browsers = browsers;
        }
        st.chosen
            .retain(|_, tid| !tid.starts_with(&prefix) || valid_targets.contains(tid));
    }

    pub fn remove_node(&self, node_id: &str) {
        let orphaned = {
            let mut st = self.state.lock().unwrap();
            st.nodes.retain(|n| n.conn.id != node_id);
            let prefix = format!("{node_id}:");
            st.chosen.retain(|_, tid| !tid.starts_with(&prefix));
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
                "Browser MCP node {node_id} disconnected while call was in flight"
            )));
        }
    }

    pub fn node_count(&self) -> usize {
        self.state.lock().unwrap().nodes.len()
    }

    pub fn browser_count(&self) -> usize {
        self.state
            .lock()
            .unwrap()
            .nodes
            .iter()
            .map(|n| n.browsers.len())
            .sum()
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
        let conns: Vec<Arc<NodeConn>> = {
            let mut st = self.state.lock().unwrap();
            st.active_sessions.remove(session_id);
            st.chosen.remove(session_id);
            st.nodes.iter().map(|n| n.conn.clone()).collect()
        };
        let msg = HubToNodeMessage::SessionClosed {
            session: session_id.to_string(),
        };
        for conn in conns {
            let _ = conn.send_message(&msg);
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

    fn all_targets(st: &RelayState) -> Vec<TargetInfo> {
        let mut out = Vec::new();
        for entry in &st.nodes {
            for b in &entry.browsers {
                out.push(TargetInfo {
                    target_id: format!("{}:{}", entry.conn.id, b.browser_id),
                    node_id: entry.conn.id.clone(),
                    node_name: entry.conn.node_name.clone(),
                    ws_addr: entry.conn.ws_addr.clone(),
                    browser_id: b.browser_id.clone(),
                    browser_name: b.name.clone(),
                    ext_node_name: b.ext_node_name.clone(),
                    ext_version: b.version.clone(),
                    connected_at_ms: b.connected_at_ms,
                });
            }
        }
        out
    }

    fn match_target_in_state(st: &RelayState, which: &str) -> Result<TargetInfo, String> {
        let targets = Self::all_targets(st);
        if targets.is_empty() {
            return Err(no_browser_message());
        }
        let needle = which.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return Err(
                "BAD_ARGS: browser/node selector cannot be empty; use the browsers action to list connected nodes"
                    .to_string(),
            );
        }

        let finish = |matches: Vec<TargetInfo>| -> Option<Result<TargetInfo, String>> {
            match matches.len() {
                0 => None,
                1 => Some(Ok(matches.into_iter().next().unwrap())),
                n => {
                    let choices = matches
                        .iter()
                        .map(|t| {
                            if let Some(ext) = &t.ext_node_name {
                                format!("{} (node={}, ext={}, {})", t.target_id, t.node_name, ext, t.browser_name)
                            } else {
                                format!("{} (node={}, {})", t.target_id, t.node_name, t.browser_name)
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    Some(Err(format!(
                        "AMBIGUOUS: {n} connected browser targets match {which:?}: {choices}; pick one by target id (e.g. n1:b1)"
                    )))
                }
            }
        };

        // 1. Exact target_id (e.g. n1:b1)
        if let Some(res) = finish(
            targets
                .iter()
                .filter(|t| t.target_id.eq_ignore_ascii_case(&needle))
                .cloned()
                .collect(),
        ) {
            return res;
        }
        // 2. Exact extension node name
        if let Some(res) = finish(
            targets
                .iter()
                .filter(|t| {
                    t.ext_node_name
                        .as_deref()
                        .is_some_and(|n| n.eq_ignore_ascii_case(&needle))
                })
                .cloned()
                .collect(),
        ) {
            return res;
        }
        // 3. Exact server node_name
        if let Some(res) = finish(
            targets
                .iter()
                .filter(|t| t.node_name.eq_ignore_ascii_case(&needle))
                .cloned()
                .collect(),
        ) {
            return res;
        }
        // 4. Exact node_id (e.g. n1)
        if let Some(res) = finish(
            targets
                .iter()
                .filter(|t| t.node_id.eq_ignore_ascii_case(&needle))
                .cloned()
                .collect(),
        ) {
            return res;
        }
        // 5. Substring match on ext_node_name, node_name, or browser_name
        if let Some(res) = finish(
            targets
                .iter()
                .filter(|t| {
                    t.ext_node_name
                        .as_deref()
                        .is_some_and(|n| n.to_ascii_lowercase().contains(&needle))
                        || t.node_name.to_ascii_lowercase().contains(&needle)
                        || t.browser_name.to_ascii_lowercase().contains(&needle)
                })
                .cloned()
                .collect(),
        ) {
            return res;
        }

        Err(format!(
            "BAD_ARGS: no connected browser target matches {which:?}; use the browsers action to list connected nodes and browsers"
        ))
    }

    pub fn match_target(&self, which: &str) -> Result<TargetInfo, String> {
        let st = self.state.lock().unwrap();
        Self::match_target_in_state(&st, which)
    }

    pub fn for_session(&self, session_id: &str) -> Option<TargetInfo> {
        let st = self.state.lock().unwrap();
        let targets = Self::all_targets(&st);
        if let Some(chosen_tid) = st.chosen.get(session_id) {
            if let Some(t) = targets.iter().find(|t| &t.target_id == chosen_tid) {
                return Some(t.clone());
            }
        }
        targets.last().cloned()
    }

    pub fn choose_browser(&self, session_id: &str, which: &str) -> Result<TargetInfo, String> {
        let mut st = self.state.lock().unwrap();
        let picked = Self::match_target_in_state(&st, which)?;
        st.chosen
            .insert(session_id.to_string(), picked.target_id.clone());
        Ok(picked)
    }

    pub fn list_browsers(&self, session_id: &str) -> String {
        let st = self.state.lock().unwrap();
        if st.nodes.is_empty() {
            return no_browser_message();
        }
        let targets = Self::all_targets(&st);
        let empty_nodes: Vec<&NodeConn> = st
            .nodes
            .iter()
            .filter(|n| n.browsers.is_empty())
            .map(|n| n.conn.as_ref())
            .collect();

        if targets.is_empty() {
            let mut lines = vec![format!(
                "{} node(s) online, 0 browser extensions connected yet (extension is not connected):",
                st.nodes.len()
            )];
            for n in empty_nodes {
                lines.push(format!(
                    "  {} [node={}] ws://{} (awaiting extension)",
                    n.id, n.node_name, n.ws_addr
                ));
            }
            return lines.join("\n");
        }

        let active_tid = st
            .chosen
            .get(session_id)
            .and_then(|id| targets.iter().find(|t| &t.target_id == id))
            .or_else(|| targets.last())
            .map(|t| t.target_id.as_str());

        let mut lines = Vec::with_capacity(targets.len() + empty_nodes.len() + 1);
        lines.push(format!(
            "{} browser target(s) across {} node(s) (* is the active target for this session):",
            targets.len(),
            st.nodes.len()
        ));
        for t in &targets {
            let mark = if Some(t.target_id.as_str()) == active_tid {
                "*"
            } else {
                " "
            };
            let ext_tag = match &t.ext_node_name {
                Some(ext) => format!(", ext={ext}"),
                None => String::new(),
            };
            lines.push(format!(
                "{mark} {} [node={}{}] {} (ext v{}, ws://{})",
                t.target_id, t.node_name, ext_tag, t.browser_name, t.ext_version, t.ws_addr
            ));
        }
        for n in empty_nodes {
            lines.push(format!(
                "  {} [node={}] (0 browsers attached, ws://{})",
                n.id, n.node_name, n.ws_addr
            ));
        }
        lines.join("\n")
    }

    pub fn list_nodes(&self, session_id: &str) -> String {
        let st = self.state.lock().unwrap();
        if st.nodes.is_empty() {
            return no_browser_message();
        }
        let targets = Self::all_targets(&st);
        let active_tid = st
            .chosen
            .get(session_id)
            .and_then(|id| targets.iter().find(|t| &t.target_id == id))
            .or_else(|| targets.last())
            .map(|t| t.target_id.as_str());

        let mut lines = Vec::new();
        lines.push(format!(
            "{} node(s) connected ({} browser extension(s) attached; * is active target):",
            st.nodes.len(),
            targets.len()
        ));
        for entry in &st.nodes {
            lines.push(format!(
                "- {} [name={}] ws://{} (server v{}, {} browser(s))",
                entry.conn.id,
                entry.conn.node_name,
                entry.conn.ws_addr,
                entry.conn.version,
                entry.browsers.len()
            ));
            if entry.browsers.is_empty() {
                lines.push("    (no browser extension connected)".to_string());
                continue;
            }
            for b in &entry.browsers {
                let tid = format!("{}:{}", entry.conn.id, b.browser_id);
                let mark = if Some(tid.as_str()) == active_tid {
                    "*"
                } else {
                    " "
                };
                let ext_tag = b
                    .ext_node_name
                    .as_deref()
                    .map(|n| format!(" [ext={n}]"))
                    .unwrap_or_default();
                lines.push(format!(
                    "  {mark} {tid} {}{ext_tag} (ext v{})",
                    b.name, b.version
                ));
            }
        }
        lines.join("\n")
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
        let (target, node_conn, req_id, rx) = {
            let mut st = self.state.lock().unwrap();
            let target = match node_override.map(str::trim).filter(|s| !s.is_empty()) {
                Some(selector) => Self::match_target_in_state(&st, selector)?,
                None => {
                    let targets = Self::all_targets(&st);
                    st.chosen
                        .get(session_id)
                        .and_then(|id| targets.iter().find(|t| &t.target_id == id).cloned())
                        .or_else(|| targets.last().cloned())
                        .ok_or_else(no_browser_message)?
                }
            };
            let node_conn = st
                .nodes
                .iter()
                .find(|n| n.conn.id == target.node_id)
                .map(|n| n.conn.clone())
                .ok_or_else(no_browser_message)?;

            st.next_call_id += 1;
            let req_id = st.next_call_id.to_string();
            let (tx, rx) = oneshot::channel();
            st.pending.insert(
                req_id.clone(),
                PendingCall {
                    node_id: target.node_id.clone(),
                    tx,
                },
            );
            (target, node_conn, req_id, rx)
        };

        let normalized_args = if args.is_null() { json!({}) } else { args };
        let msg = HubToNodeMessage::ToolCall {
            id: req_id.clone(),
            session: session_id.to_string(),
            browser_id: target.browser_id,
            tool: tool.to_string(),
            args: normalized_args,
        };

        if let Err(err) = node_conn.send_message(&msg) {
            let mut st = self.state.lock().unwrap();
            st.pending.remove(&req_id);
            return Err(format!(
                "couldn't reach Browser MCP node {} ({}): {err}",
                target.node_id, target.node_name
            ));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Browser MCP node dropped the pending call".to_string()),
            Err(_) => {
                let mut st = self.state.lock().unwrap();
                st.pending.remove(&req_id);
                Err(format!(
                    "WAIT_TIMEOUT: Browser MCP node {} ({}) did not answer within {}s; the page or a user approval prompt may still be pending",
                    target.node_id,
                    target.node_name,
                    timeout.as_secs()
                ))
            }
        }
    }
}

pub fn no_browser_message() -> String {
    "Browser MCP node/extension is not connected. Start browser-mcp-server (--node-name <name>) and load extension/ in Chrome or Edge."
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_browser(id: &str, name: &str, ext_node_name: Option<&str>) -> NodeBrowserInfo {
        NodeBrowserInfo {
            browser_id: id.to_string(),
            name: name.to_string(),
            version: "0.2.0".to_string(),
            agent: "Mozilla/5.0".to_string(),
            ext_node_name: ext_node_name.map(str::to_string),
            connected_at_ms: 100,
        }
    }

    #[test]
    fn picks_targets_across_multiple_nodes_and_resolves_selectors() {
        let relay = BrowserRelay::new();
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (tx2, _rx2) = mpsc::unbounded_channel();

        let n1 = relay.add_node(
            "office".into(),
            "127.0.0.1:19225".into(),
            "0.2.0".into(),
            vec![mk_browser("b1", "Edge 131", Some("ext-office"))],
            tx1,
        );
        let n2 = relay.add_node(
            "sandbox".into(),
            "127.0.0.1:19226".into(),
            "0.2.0".into(),
            vec![mk_browser("b1", "Chrome 132", None)],
            tx2,
        );
        assert_eq!(n1.id, "n1");
        assert_eq!(n2.id, "n2");
        assert_eq!(relay.node_count(), 2);
        assert_eq!(relay.browser_count(), 2);

        // Default goes to latest connected target
        assert_eq!(relay.for_session("s1").unwrap().target_id, "n2:b1");

        // Match by node_name
        let t_office = relay.choose_browser("s1", "office").unwrap();
        assert_eq!(t_office.target_id, "n1:b1");
        assert_eq!(relay.for_session("s1").unwrap().target_id, "n1:b1");

        // Match by ext_node_name
        assert_eq!(relay.match_target("ext-office").unwrap().target_id, "n1:b1");

        // Match by target_id
        assert_eq!(relay.match_target("n2:b1").unwrap().node_name, "sandbox");

        // Substring on browser name
        assert_eq!(relay.match_target("chrome").unwrap().target_id, "n2:b1");

        // Removing node n1 clears chosen and falls back to n2:b1
        relay.remove_node("n1");
        assert_eq!(relay.for_session("s1").unwrap().target_id, "n2:b1");
    }

    #[test]
    fn detects_ambiguous_selectors_and_clears_stale_browsers() {
        let relay = BrowserRelay::new();
        let (tx1, _rx1) = mpsc::unbounded_channel();
        relay.add_node(
            "shared".into(),
            "127.0.0.1:19225".into(),
            "0.2.0".into(),
            vec![
                mk_browser("b1", "Edge 131", None),
                mk_browser("b2", "Edge 132", None),
            ],
            tx1,
        );

        let err = relay.match_target("shared").unwrap_err();
        assert!(err.starts_with("AMBIGUOUS:"), "err={err}");

        relay.choose_browser("s1", "n1:b2").unwrap();
        assert_eq!(relay.for_session("s1").unwrap().target_id, "n1:b2");

        // Remove b2 from node n1 -> chosen should fall back to b1
        relay.update_node_browsers("n1", vec![mk_browser("b1", "Edge 131", None)]);
        assert_eq!(relay.for_session("s1").unwrap().target_id, "n1:b1");
    }

    #[test]
    fn register_and_cleanup_session_notifies_nodes() {
        let relay = BrowserRelay::new();
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (tx2, mut rx2) = mpsc::unbounded_channel();

        relay.register_session("mcp-stdio");
        assert_eq!(relay.active_sessions(), vec!["mcp-stdio"]);

        relay.add_node("office".into(), "127.0.0.1:19225".into(), "0.2.0".into(), vec![], tx1);
        relay.add_node("lab".into(), "127.0.0.1:19226".into(), "0.2.0".into(), vec![], tx2);

        // Drain Welcome + SessionsSync on both nodes
        for rx in [&mut rx1, &mut rx2] {
            let welcome: HubToNodeMessage = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            assert!(matches!(welcome, HubToNodeMessage::Welcome { .. }));
            let sync: HubToNodeMessage = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            match sync {
                HubToNodeMessage::SessionsSync { active } => assert_eq!(active, vec!["mcp-stdio"]),
                other => panic!("unexpected: {other:?}"),
            }
        }

        relay.cleanup_session("mcp-stdio");
        assert!(relay.active_sessions().is_empty());

        for rx in [&mut rx1, &mut rx2] {
            let closed: HubToNodeMessage = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            match closed {
                HubToNodeMessage::SessionClosed { session } => assert_eq!(session, "mcp-stdio"),
                other => panic!("unexpected: {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn disconnect_fails_pending_call_immediately() {
        let relay = BrowserRelay::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let node = relay.add_node(
            "office".into(),
            "127.0.0.1:19225".into(),
            "0.2.0".into(),
            vec![mk_browser("b1", "Chrome 131", None)],
            tx,
        );
        let node_id = node.id.clone();

        let relay_bg = relay.clone();
        tokio::spawn(async move {
            while let Some(raw) = rx.recv().await {
                if let Ok(HubToNodeMessage::ToolCall { .. }) = serde_json::from_str(&raw) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    relay_bg.remove_node(&node_id);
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

    #[test]
    fn lists_nodes_with_ws_addresses_and_empty_nodes() {
        let relay = BrowserRelay::new();
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (tx2, _rx2) = mpsc::unbounded_channel();

        relay.add_node(
            "office".into(),
            "127.0.0.1:19225".into(),
            "0.2.0".into(),
            vec![mk_browser("b1", "Edge 131", Some("edge-office"))],
            tx1,
        );
        relay.add_node(
            "idle-lab".into(),
            "127.0.0.1:19226".into(),
            "0.2.0".into(),
            vec![],
            tx2,
        );

        let text = relay.list_nodes("s1");
        assert!(text.contains("2 node(s) connected (1 browser extension(s) attached; * is active target):"), "text={text}");
        assert!(text.contains("- n1 [name=office] ws://127.0.0.1:19225 (server v0.2.0, 1 browser(s))"), "text={text}");
        assert!(text.contains("* n1:b1 Edge 131 [ext=edge-office] (ext v0.2.0)"), "text={text}");
        assert!(text.contains("- n2 [name=idle-lab] ws://127.0.0.1:19226 (server v0.2.0, 0 browser(s))"), "text={text}");
        assert!(text.contains("(no browser extension connected)"), "text={text}");
    }
}
