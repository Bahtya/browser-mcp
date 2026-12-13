use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::recorder::RecordingManager;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub agent: String,
    pub connected_at_ms: u64,
}

pub struct BrowserConn {
    pub id: String,
    pub version: String,
    pub agent: String,
    pub name: String,
    pub connected_at_ms: u64,
    tx: mpsc::UnboundedSender<String>,
}

impl BrowserConn {
    pub fn info(&self) -> BrowserInfo {
        BrowserInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            version: self.version.clone(),
            agent: self.agent.clone(),
            connected_at_ms: self.connected_at_ms,
        }
    }

    pub fn send_text(&self, text: String) -> Result<(), String> {
        self.tx
            .send(text)
            .map_err(|_| "browser WebSocket channel closed".to_string())
    }
}

struct PendingCall {
    conn_id: String,
    tx: oneshot::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct RelayState {
    next_browser_id: u64,
    next_call_id: u64,
    conns: Vec<Arc<BrowserConn>>,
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
        tx: mpsc::UnboundedSender<String>,
    ) -> Arc<BrowserConn> {
        let mut st = self.state.lock().unwrap();
        st.next_browser_id += 1;
        let id = format!("b{}", st.next_browser_id);
        let name = parse_browser_name(&agent);
        let connected_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let conn = Arc::new(BrowserConn {
            id,
            version,
            agent,
            name,
            connected_at_ms,
            tx,
        });
        st.conns.push(conn.clone());
        conn
    }

    pub fn remove_conn(&self, conn_id: &str) {
        let orphaned = {
            let mut st = self.state.lock().unwrap();
            st.conns.retain(|c| c.id != conn_id);
            st.chosen.retain(|_, chosen_id| chosen_id != conn_id);
            let ids: Vec<String> = st
                .pending
                .iter()
                .filter(|(_, call)| call.conn_id == conn_id)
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

    pub fn sync_sessions_to(&self, conn: &BrowserConn) {
        let active = self.active_sessions();
        let msg = json!({
            "type": "sessions_sync",
            "active": active,
        })
        .to_string();
        let _ = conn.send_text(msg);
    }

    pub fn cleanup_session(&self, session_id: &str) {
        self.recorder.cancel(session_id);
        let conns = {
            let mut st = self.state.lock().unwrap();
            st.active_sessions.remove(session_id);
            st.chosen.remove(session_id);
            st.conns.clone()
        };
        let msg = json!({
            "type": "session_closed",
            "session": session_id,
        })
        .to_string();
        for conn in conns {
            let _ = conn.send_text(msg.clone());
        }
    }

    pub fn conn_count(&self) -> usize {
        self.state.lock().unwrap().conns.len()
    }

    pub fn for_session(&self, session_id: &str) -> Option<Arc<BrowserConn>> {
        let st = self.state.lock().unwrap();
        if let Some(chosen_id) = st.chosen.get(session_id) {
            if let Some(c) = st.conns.iter().find(|c| &c.id == chosen_id) {
                return Some(c.clone());
            }
        }
        st.conns.last().cloned()
    }

    pub fn list_browsers(&self, session_id: &str) -> String {
        let st = self.state.lock().unwrap();
        if st.conns.is_empty() {
            return no_browser_message();
        }
        let active_id = st
            .chosen
            .get(session_id)
            .and_then(|id| st.conns.iter().find(|c| &c.id == id))
            .or_else(|| st.conns.last())
            .map(|c| c.id.as_str());

        let mut lines = Vec::with_capacity(st.conns.len() + 1);
        lines.push(format!(
            "{} browser(s) connected (* is the one this session's calls go to):",
            st.conns.len()
        ));
        for c in &st.conns {
            let mark = if Some(c.id.as_str()) == active_id {
                "*"
            } else {
                " "
            };
            lines.push(format!(
                "{mark} {} {} (extension {})",
                c.id, c.name, c.version
            ));
        }
        lines.join("\n")
    }

    pub fn choose_browser(&self, session_id: &str, which: &str) -> Result<BrowserInfo, String> {
        let needle = which.trim().to_ascii_lowercase();
        let mut st = self.state.lock().unwrap();
        if st.conns.is_empty() {
            return Err(no_browser_message());
        }
        let mut matches: Vec<Arc<BrowserConn>> = Vec::new();
        for c in &st.conns {
            if c.id.eq_ignore_ascii_case(&needle) {
                matches = vec![c.clone()];
                break;
            }
            if !needle.is_empty() && c.name.to_ascii_lowercase().contains(&needle) {
                matches.push(c.clone());
            }
        }
        match matches.len() {
            0 => Err(format!(
                "BAD_ARGS: no connected browser matches {which:?}; use the browsers action to list connected browsers"
            )),
            1 => {
                let picked = matches.remove(0);
                st.chosen.insert(session_id.to_string(), picked.id.clone());
                Ok(picked.info())
            }
            n => Err(format!(
                "AMBIGUOUS: {n} connected browsers match {which:?}; pick one by its id (b1, b2, ...)"
            )),
        }
    }

    pub fn status_snapshot(&self) -> Value {
        let st = self.state.lock().unwrap();
        let browsers: Vec<BrowserInfo> = st.conns.iter().map(|c| c.info()).collect();
        json!({
            "connected": !browsers.is_empty(),
            "count": browsers.len(),
            "browsers": browsers,
        })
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

    pub async fn call(
        &self,
        session_id: &str,
        tool: &str,
        args: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let conn = self.for_session(session_id).ok_or_else(no_browser_message)?;

        let (req_id, rx) = {
            let mut st = self.state.lock().unwrap();
            st.next_call_id += 1;
            let req_id = st.next_call_id.to_string();
            let (tx, rx) = oneshot::channel();
            st.pending.insert(
                req_id.clone(),
                PendingCall {
                    conn_id: conn.id.clone(),
                    tx,
                },
            );
            (req_id, rx)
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
            return Err(format!("couldn't reach Browser extension: {err}"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Browser extension dropped the pending call".to_string()),
            Err(_) => {
                let mut st = self.state.lock().unwrap();
                st.pending.remove(&req_id);
                Err(format!(
                    "WAIT_TIMEOUT: Browser extension did not answer within {}s; the page or a user approval prompt may still be pending",
                    timeout.as_secs()
                ))
            }
        }
    }
}

pub fn no_browser_message() -> String {
    "Browser MCP extension is not connected. Load extension/ in Chrome or Edge (chrome://extensions -> Load unpacked) and verify the gateway address in the extension popup.".to_string()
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
    fn picks_last_connected_and_supports_switching() {
        let relay = BrowserRelay::new();
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (tx2, _rx2) = mpsc::unbounded_channel();
        let b1 = relay.add_conn("0.1.0".into(), "Chrome/131".into(), tx1);
        let b2 = relay.add_conn("0.1.0".into(), "Edg/131".into(), tx2);
        assert_eq!(b1.id, "b1");
        assert_eq!(b2.id, "b2");

        assert_eq!(relay.for_session("s1").unwrap().id, "b2");
        relay.choose_browser("s1", "chrome").unwrap();
        assert_eq!(relay.for_session("s1").unwrap().id, "b1");
        assert_eq!(relay.for_session("s2").unwrap().id, "b2");

        relay.remove_conn("b1");
        assert_eq!(relay.for_session("s1").unwrap().id, "b2");
    }

    #[tokio::test]
    async fn disconnect_fails_pending_call_immediately() {
        let relay = BrowserRelay::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let conn = relay.add_conn("0.1.0".into(), "Chrome/131".into(), tx);
        let conn_id = conn.id.clone();

        let relay_bg = relay.clone();
        tokio::spawn(async move {
            let _ = rx.recv().await;
            tokio::time::sleep(Duration::from_millis(20)).await;
            relay_bg.remove_conn(&conn_id);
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
    fn register_and_cleanup_session_notifies_extensions() {
        let relay = BrowserRelay::new();
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let conn1 = relay.add_conn("0.1.0".into(), "Chrome/131".into(), tx1);
        let _conn2 = relay.add_conn("0.1.0".into(), "Edg/131".into(), tx2);

        relay.register_session("pipe-2");
        relay.register_session("pipe-1");
        assert_eq!(relay.active_sessions(), vec!["pipe-1", "pipe-2"]);

        relay.sync_sessions_to(&conn1);
        let sync_raw = rx1.try_recv().expect("sync message should be sent");
        let sync_val: Value = serde_json::from_str(&sync_raw).unwrap();
        assert_eq!(sync_val["type"], "sessions_sync");
        assert_eq!(sync_val["active"], json!(["pipe-1", "pipe-2"]));

        relay.cleanup_session("pipe-1");
        assert_eq!(relay.active_sessions(), vec!["pipe-2"]);

        for rx in [&mut rx1, &mut rx2] {
            let closed_raw = rx.try_recv().expect("session_closed should be broadcast");
            let closed_val: Value = serde_json::from_str(&closed_raw).unwrap();
            assert_eq!(closed_val["type"], "session_closed");
            assert_eq!(closed_val["session"], "pipe-1");
        }
    }
}
