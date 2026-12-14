use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DEFAULT_PIPE_NAME: &str = r"\\.\pipe\browser-mcp";
pub const WINDOWS_PIPE_PREFIX: &str = r"\\.\pipe\";
pub const DEFAULT_WS_PORT: u16 = 19225;
pub const DEFAULT_WS_PORT_SCAN_COUNT: u16 = 20;
pub const DEFAULT_WS_LISTEN: &str = "127.0.0.1:19225";
pub const WS_EXTENSION_PATH: &str = "/ws/extension";
pub const HTTP_STATUS_PATH: &str = "/status";

pub const ENV_PIPE_NAME: &str = "BROWSER_MCP_PIPE";
pub const ENV_WS_LISTEN: &str = "BROWSER_MCP_LISTEN";
pub const ENV_WS_PORT: &str = "BROWSER_MCP_PORT";
pub const ENV_WS_TOKEN: &str = "BROWSER_MCP_TOKEN";
pub const ENV_NODE_NAME: &str = "BROWSER_MCP_NODE_NAME";

pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-03-26", "2024-11-05"];
pub const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";

/// Normalizes and validates a Windows Named Pipe path.
///
/// Accepts either a full `\\.\pipe\<name>` path (case-insensitive prefix) or a
/// bare `<name>` suffix, returning the canonical `\\.\pipe\<name>` form.
pub fn normalize_windows_pipe_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("MCP IPC pipe name cannot be empty".to_string());
    }

    let suffix = if trimmed.len() >= WINDOWS_PIPE_PREFIX.len()
        && trimmed[..WINDOWS_PIPE_PREFIX.len()].eq_ignore_ascii_case(WINDOWS_PIPE_PREFIX)
    {
        &trimmed[WINDOWS_PIPE_PREFIX.len()..]
    } else {
        trimmed
    };

    if suffix.is_empty() {
        return Err("MCP IPC pipe name must include a name after \\\\.\\pipe\\".to_string());
    }
    if suffix.len() > 200 {
        return Err("MCP IPC pipe name must be 200 characters or fewer".to_string());
    }
    if suffix == "." || suffix == ".." || suffix.contains("..") {
        return Err("MCP IPC pipe name cannot contain relative path segments".to_string());
    }
    if suffix.chars().any(|ch| {
        ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '\\' | '/' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err(
            "MCP IPC pipe name contains invalid characters (whitespace, slashes, quotes, or wildcards are not allowed)"
                .to_string(),
        );
    }

    Ok(format!("{WINDOWS_PIPE_PREFIX}{suffix}"))
}

pub fn validate_node_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Node name cannot be empty".to_string());
    }
    if trimmed.chars().count() > 64 {
        return Err("Node name must be 64 characters or fewer".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Node name cannot contain control characters".to_string());
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeBrowserInfo {
    pub browser_id: String,
    pub name: String,
    pub version: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext_node_name: Option<String>,
    pub connected_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NodeToHubMessage {
    NodeHello {
        node_name: String,
        ws_addr: String,
        version: String,
        browsers: Vec<NodeBrowserInfo>,
    },
    BrowsersUpdate {
        browsers: Vec<NodeBrowserInfo>,
    },
    ToolResult {
        id: String,
        result: Value,
    },
    Pong,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToNodeMessage {
    Welcome {
        hub_version: String,
        node_id: String,
    },
    ToolCall {
        id: String,
        session: String,
        browser_id: String,
        tool: String,
        args: Value,
    },
    SessionClosed {
        session: String,
    },
    SessionsSync {
        active: Vec<String>,
    },
    Ping,
}

pub fn negotiate_protocol_version(client_version: Option<&str>) -> String {
    if let Some(v) = client_version.map(str::trim).filter(|v| !v.is_empty()) {
        if SUPPORTED_PROTOCOL_VERSIONS.contains(&v) {
            return v.to_string();
        }
    }
    DEFAULT_PROTOCOL_VERSION.to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct JsonRpcRequest {
    #[serde(default)]
    pub jsonrpc: Option<String>,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }

    pub fn to_json_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|e| {
            json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32603, "message": format!("serialization error: {e}") }
            })
            .to_string()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_bare_and_prefixed_names() {
        assert_eq!(
            normalize_windows_pipe_name("browser-mcp").unwrap(),
            r"\\.\pipe\browser-mcp"
        );
        assert_eq!(
            normalize_windows_pipe_name(r"\\.\PIPE\custom-pipe_1").unwrap(),
            r"\\.\pipe\custom-pipe_1"
        );
    }

    #[test]
    fn normalize_rejects_invalid_pipe_names() {
        assert!(normalize_windows_pipe_name("").is_err());
        assert!(normalize_windows_pipe_name(r"\\.\pipe\").is_err());
        assert!(normalize_windows_pipe_name(r"a\b").is_err());
        assert!(normalize_windows_pipe_name("bad name").is_err());
        assert!(normalize_windows_pipe_name("..").is_err());
        assert!(normalize_windows_pipe_name(&"a".repeat(201)).is_err());
    }

    #[test]
    fn negotiates_supported_protocol_versions() {
        assert_eq!(negotiate_protocol_version(Some("2024-11-05")), "2024-11-05");
        assert_eq!(negotiate_protocol_version(Some("2025-03-26")), "2025-03-26");
        assert_eq!(negotiate_protocol_version(Some("2099-01-01")), "2025-03-26");
        assert_eq!(negotiate_protocol_version(None), "2025-03-26");
    }

    #[test]
    fn serializes_json_rpc_responses() {
        let ok = JsonRpcResponse::ok(json!(1), json!({"ok": true})).to_json_line();
        let v: Value = serde_json::from_str(&ok).unwrap();
        assert_eq!(v["jsonrpc"], "2.0");
        assert_eq!(v["id"], 1);
        assert_eq!(v["result"]["ok"], true);
        assert!(v.get("error").is_none());

        let err = JsonRpcResponse::err(json!("req-2"), -32601, "method not found").to_json_line();
        let v: Value = serde_json::from_str(&err).unwrap();
        assert_eq!(v["error"]["code"], -32601);
        assert_eq!(v["error"]["message"], "method not found");
    }

    #[test]
    fn validates_node_names_and_roundtrips_hub_node_messages() {
        assert_eq!(validate_node_name(" office-edge ").unwrap(), "office-edge");
        assert!(validate_node_name("").is_err());
        assert!(validate_node_name("   ").is_err());
        assert!(validate_node_name("bad\nname").is_err());
        assert!(validate_node_name(&"a".repeat(65)).is_err());

        let hello = NodeToHubMessage::NodeHello {
            node_name: "work".to_string(),
            ws_addr: "127.0.0.1:19225".to_string(),
            version: "0.2.0".to_string(),
            browsers: vec![NodeBrowserInfo {
                browser_id: "b1".to_string(),
                name: "Edge 131".to_string(),
                version: "0.2.0".to_string(),
                agent: "Mozilla/5.0 Edg/131".to_string(),
                ext_node_name: Some("ext-work".to_string()),
                connected_at_ms: 1234,
            }],
        };
        let hello_raw = serde_json::to_string(&hello).unwrap();
        let hello_parsed: NodeToHubMessage = serde_json::from_str(&hello_raw).unwrap();
        match hello_parsed {
            NodeToHubMessage::NodeHello { node_name, browsers, .. } => {
                assert_eq!(node_name, "work");
                assert_eq!(browsers.len(), 1);
                assert_eq!(browsers[0].ext_node_name.as_deref(), Some("ext-work"));
            }
            other => panic!("unexpected variant: {other:?}"),
        }

        let call = HubToNodeMessage::ToolCall {
            id: "1".to_string(),
            session: "mcp-stdio".to_string(),
            browser_id: "b1".to_string(),
            tool: "browser_snapshot".to_string(),
            args: json!({ "interactive": true }),
        };
        let call_raw = serde_json::to_string(&call).unwrap();
        let call_parsed: HubToNodeMessage = serde_json::from_str(&call_raw).unwrap();
        match call_parsed {
            HubToNodeMessage::ToolCall { browser_id, tool, .. } => {
                assert_eq!(browser_id, "b1");
                assert_eq!(tool, "browser_snapshot");
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
