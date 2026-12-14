pub mod node_relay;
pub mod pipe_client;
pub mod ws_server;

use std::env;
use std::io::ErrorKind;
use std::net::SocketAddr;

use browser_mcp_protocol::{
    normalize_windows_pipe_name, validate_node_name, DEFAULT_PIPE_NAME, DEFAULT_WS_PORT,
    DEFAULT_WS_PORT_SCAN_COUNT, ENV_NODE_NAME, ENV_PIPE_NAME, ENV_WS_LISTEN, ENV_WS_PORT,
    ENV_WS_TOKEN, HTTP_STATUS_PATH, WS_EXTENSION_PATH,
};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::node_relay::NodeRelay;
use crate::ws_server::{is_loopback_listen_addr, serve_ws, WsServerState};

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub node_name: Option<String>,
    pub pipe_name: String,
    pub listen_addr: Option<String>,
    pub ext_port: Option<u16>,
    pub token: Option<String>,
    pub allow_any_origin: bool,
    pub help: bool,
    pub version: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            node_name: None,
            pipe_name: DEFAULT_PIPE_NAME.to_string(),
            listen_addr: None,
            ext_port: None,
            token: None,
            allow_any_origin: false,
            help: false,
            version: false,
        }
    }
}

pub fn usage_text() -> &'static str {
    "Browser MCP Node Server (WebSocket Browser Extension Gateway <-> Windows Named Pipe Client to Hub)\n\
     \n\
     Usage:\n\
       browser-mcp-server [OPTIONS]\n\
     \n\
     Options:\n\
       --node-name <name>   Environment identifier for this browser node (default: node-<port>)\n\
       --pipe <name>        Hub Windows Named Pipe path or name (default: \\\\.\\pipe\\browser-mcp)\n\
       --ext-port <port>    Exact loopback WebSocket port for extension (default: auto-scan 19225..19244)\n\
       --listen <addr>      Exact WebSocket listen address (overrides --ext-port)\n\
       --token <secret>     Optional gateway token (required when --listen is non-loopback)\n\
       --allow-any-origin   Allow non-extension WebSocket origins (for local tests only)\n\
       -V, --version        Print version and exit\n\
       -h, --help           Print this help and exit\n\
     \n\
     Environment:\n\
       BROWSER_MCP_NODE_NAME  Default node name\n\
       BROWSER_MCP_PIPE       Override hub Named Pipe path or name\n\
       BROWSER_MCP_PORT       Override exact WebSocket port\n\
       BROWSER_MCP_LISTEN     Override exact WebSocket listen address\n\
       BROWSER_MCP_TOKEN      Override gateway token"
}

fn parse_port(raw: &str) -> Result<u16, String> {
    let port = raw
        .trim()
        .parse::<u16>()
        .map_err(|_| format!("invalid --ext-port value: {raw}"))?;
    if port == 0 {
        return Err("--ext-port must be between 1 and 65535".to_string());
    }
    Ok(port)
}

pub fn parse_args<I, S>(args: I) -> Result<ServerConfig, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut cfg = ServerConfig::default();

    if let Ok(env_node) = env::var(ENV_NODE_NAME) {
        if !env_node.trim().is_empty() {
            cfg.node_name = Some(validate_node_name(&env_node)?);
        }
    }
    if let Ok(env_pipe) = env::var(ENV_PIPE_NAME) {
        if !env_pipe.trim().is_empty() {
            cfg.pipe_name = normalize_windows_pipe_name(&env_pipe)?;
        }
    }
    if let Ok(env_listen) = env::var(ENV_WS_LISTEN) {
        if !env_listen.trim().is_empty() {
            cfg.listen_addr = Some(env_listen.trim().to_string());
        }
    }
    if let Ok(env_port) = env::var(ENV_WS_PORT) {
        if !env_port.trim().is_empty() {
            cfg.ext_port = Some(parse_port(&env_port)?);
        }
    }
    if let Ok(env_token) = env::var(ENV_WS_TOKEN) {
        if !env_token.trim().is_empty() {
            cfg.token = Some(env_token.trim().to_string());
        }
    }

    let mut iter = args.into_iter().map(Into::into);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                cfg.help = true;
                return Ok(cfg);
            }
            "-V" | "--version" => {
                cfg.version = true;
                return Ok(cfg);
            }
            "--allow-any-origin" => cfg.allow_any_origin = true,
            "--node-name" => {
                let val = iter.next().ok_or("missing value for --node-name")?;
                cfg.node_name = Some(validate_node_name(&val)?);
            }
            "--pipe" => {
                let val = iter.next().ok_or("missing value for --pipe")?;
                cfg.pipe_name = normalize_windows_pipe_name(&val)?;
            }
            "--listen" => {
                let val = iter.next().ok_or("missing value for --listen")?;
                let trimmed = val.trim().to_string();
                if trimmed.is_empty() {
                    return Err("--listen cannot be empty".to_string());
                }
                cfg.listen_addr = Some(trimmed);
            }
            "--ext-port" => {
                let val = iter.next().ok_or("missing value for --ext-port")?;
                cfg.ext_port = Some(parse_port(&val)?);
            }
            "--token" => {
                let val = iter.next().ok_or("missing value for --token")?;
                let trimmed = val.trim().to_string();
                cfg.token = if trimmed.is_empty() { None } else { Some(trimmed) };
            }
            _ => {
                if let Some(val) = arg.strip_prefix("--node-name=") {
                    cfg.node_name = Some(validate_node_name(val)?);
                } else if let Some(val) = arg.strip_prefix("--pipe=") {
                    cfg.pipe_name = normalize_windows_pipe_name(val)?;
                } else if let Some(val) = arg.strip_prefix("--listen=") {
                    let trimmed = val.trim().to_string();
                    if trimmed.is_empty() {
                        return Err("--listen cannot be empty".to_string());
                    }
                    cfg.listen_addr = Some(trimmed);
                } else if let Some(val) = arg.strip_prefix("--ext-port=") {
                    cfg.ext_port = Some(parse_port(val)?);
                } else if let Some(val) = arg.strip_prefix("--token=") {
                    let trimmed = val.trim().to_string();
                    cfg.token = if trimmed.is_empty() { None } else { Some(trimmed) };
                } else {
                    return Err(format!("unknown argument: {arg}\n\n{}", usage_text()));
                }
            }
        }
    }

    if let Some(addr) = &cfg.listen_addr {
        if !is_loopback_listen_addr(addr) && cfg.token.as_deref().unwrap_or("").is_empty() {
            return Err(format!(
                "Refusing to listen on non-loopback address {addr} without --token (or {ENV_WS_TOKEN})"
            ));
        }
    }

    Ok(cfg)
}

pub async fn bind_ws_listener(
    listen_addr: Option<&str>,
    ext_port: Option<u16>,
) -> Result<(TcpListener, SocketAddr, bool), String> {
    if let Some(addr) = listen_addr {
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| format!("failed to bind WebSocket server on {addr}: {e}"))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read local listen address: {e}"))?;
        return Ok((listener, local_addr, false));
    }

    if let Some(port) = ext_port {
        let addr = format!("127.0.0.1:{port}");
        let listener = TcpListener::bind(&addr)
            .await
            .map_err(|e| format!("failed to bind WebSocket server on {addr}: {e}"))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read local listen address: {e}"))?;
        return Ok((listener, local_addr, false));
    }

    for offset in 0..DEFAULT_WS_PORT_SCAN_COUNT {
        let port = DEFAULT_WS_PORT + offset;
        let addr = format!("127.0.0.1:{port}");
        match TcpListener::bind(&addr).await {
            Ok(listener) => {
                let local_addr = listener
                    .local_addr()
                    .map_err(|e| format!("failed to read local listen address: {e}"))?;
                return Ok((listener, local_addr, port != DEFAULT_WS_PORT));
            }
            Err(err) if err.kind() == ErrorKind::AddrInUse => continue,
            Err(err) => {
                return Err(format!("failed to bind WebSocket server on {addr}: {err}"));
            }
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("failed to bind fallback ephemeral WebSocket port: {e}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("failed to read local listen address: {e}"))?;
    Ok((listener, local_addr, true))
}

pub async fn run_server(cfg: ServerConfig) -> Result<(), String> {
    let (listener, local_addr, auto_shifted) =
        bind_ws_listener(cfg.listen_addr.as_deref(), cfg.ext_port).await?;
    let effective_node_name = cfg
        .node_name
        .clone()
        .unwrap_or_else(|| format!("node-{}", local_addr.port()));

    let relay = NodeRelay::new(
        effective_node_name.clone(),
        local_addr.to_string(),
        local_addr.port(),
    );

    let shutdown = CancellationToken::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: cfg.token.clone(),
        allow_any_origin: cfg.allow_any_origin,
    };

    eprintln!("[browser-mcp-node] Node name: {effective_node_name}");
    if auto_shifted {
        eprintln!(
            "[browser-mcp-node] Extension WebSocket listening on ws://{local_addr}{WS_EXTENSION_PATH} (auto-assigned to avoid port conflict)"
        );
    } else {
        eprintln!(
            "[browser-mcp-node] Extension WebSocket listening on ws://{local_addr}{WS_EXTENSION_PATH}"
        );
    }
    eprintln!("[browser-mcp-node] Status endpoint: http://{local_addr}{HTTP_STATUS_PATH}");
    eprintln!("[browser-mcp-node] Target MCP client hub pipe: {}", cfg.pipe_name);
    if cfg.token.is_some() {
        eprintln!("[browser-mcp-node] Gateway token authentication: ENABLED");
    }

    let sig_token = shutdown.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            eprintln!("[browser-mcp-node] Ctrl+C received, shutting down...");
            sig_token.cancel();
        }
    });

    let ws_shutdown = shutdown.clone();
    let ws_task = tokio::spawn(async move { serve_ws(ws_state, listener, ws_shutdown).await });

    #[cfg(windows)]
    {
        let pipe_shutdown = shutdown.clone();
        let pipe_name = cfg.pipe_name.clone();
        pipe_client::run_named_pipe_client_loop(relay, pipe_name, pipe_shutdown).await;
    }

    #[cfg(not(windows))]
    {
        shutdown.cancelled().await;
    }

    shutdown.cancel();
    let ws_res = ws_task
        .await
        .map_err(|e| format!("WebSocket server task panicked: {e}"))?;

    if let Err(e) = ws_res {
        return Err(format!("WebSocket server error: {e}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_args_validates_flags_node_name_and_non_loopback_token_rule() {
        let def = parse_args(std::iter::empty::<&str>()).unwrap();
        assert_eq!(def.pipe_name, DEFAULT_PIPE_NAME);
        assert!(def.node_name.is_none());
        assert!(def.listen_addr.is_none());
        assert!(def.ext_port.is_none());
        assert!(def.token.is_none());
        assert!(!def.allow_any_origin);

        let custom = parse_args([
            "--node-name=office-edge",
            "--pipe=custom-pipe",
            "--ext-port=19240",
            "--token=my-secret",
            "--allow-any-origin",
        ])
        .unwrap();
        assert_eq!(custom.node_name.as_deref(), Some("office-edge"));
        assert_eq!(custom.pipe_name, r"\\.\pipe\custom-pipe");
        assert_eq!(custom.ext_port, Some(19240));
        assert_eq!(custom.token.as_deref(), Some("my-secret"));
        assert!(custom.allow_any_origin);

        assert!(parse_args(["--listen", "0.0.0.0:19230"]).is_err());
        assert!(parse_args(["--ext-port", "0"]).is_err());
        assert!(parse_args(["--node-name", "   "]).is_err());
        assert!(parse_args(["--unknown-flag"]).is_err());
    }

    #[tokio::test]
    async fn bind_ws_listener_avoids_port_conflicts_automatically() {
        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        let explicit_err = bind_ws_listener(None, Some(busy_port)).await.unwrap_err();
        assert!(explicit_err.contains("failed to bind"), "err={explicit_err}");

        let (l1, addr1, _) = bind_ws_listener(None, None).await.unwrap();
        let (l2, addr2, shifted2) = bind_ws_listener(None, None).await.unwrap();
        assert_ne!(addr1.port(), addr2.port());
        assert!(shifted2 || addr1.port() != DEFAULT_WS_PORT);
        drop(l1);
        drop(l2);
        drop(occupied);
    }
}
