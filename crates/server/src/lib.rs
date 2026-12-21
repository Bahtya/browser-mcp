pub mod image_util;
pub mod mcp;
pub mod pipe_server;
pub mod recorder;
pub mod relay;
pub mod tools;
pub mod ws_server;

use std::env;
use std::net::SocketAddr;
use std::sync::Arc;

use browser_mcp_protocol::{
    normalize_windows_pipe_name, DEFAULT_PIPE_NAME, DEFAULT_WS_LISTEN, ENV_PIPE_NAME,
    ENV_WS_LISTEN, ENV_WS_TOKEN, HTTP_STATUS_PATH, WS_EXTENSION_PATH,
};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::relay::BrowserRelay;
use crate::ws_server::{is_loopback_listen_addr, serve_ws, WsServerState};

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub pipe_name: String,
    pub listen_addr: String,
    pub token: Option<String>,
    pub allow_any_origin: bool,
    pub help: bool,
    pub version: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            pipe_name: DEFAULT_PIPE_NAME.to_string(),
            listen_addr: DEFAULT_WS_LISTEN.to_string(),
            token: None,
            allow_any_origin: false,
            help: false,
            version: false,
        }
    }
}

pub fn usage_text() -> &'static str {
    "Browser MCP Server (1 Named Pipe MCP hub for M concurrent clients <-> WebSocket gateway for N named extension nodes)\n\
     \n\
     Usage:\n\
       browser-mcp-server [OPTIONS]\n\
     \n\
     Options:\n\
       --pipe <name>        Windows Named Pipe path or name (default: \\\\.\\pipe\\browser-mcp)\n\
       --listen <addr>      WebSocket listen address (default: 127.0.0.1:19225)\n\
       --token <secret>     Optional gateway token (required when --listen is non-loopback)\n\
       --allow-any-origin   Allow non-extension WebSocket origins (for local tests only)\n\
       -V, --version        Print version and exit\n\
       -h, --help           Print this help and exit\n\
     \n\
     Environment:\n\
       BROWSER_MCP_PIPE    Override Named Pipe path or name\n\
       BROWSER_MCP_LISTEN  Override WebSocket listen address\n\
       BROWSER_MCP_TOKEN   Override gateway token"
}

pub fn parse_args<I, S>(args: I) -> Result<ServerConfig, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut cfg = ServerConfig::default();

    if let Ok(env_pipe) = env::var(ENV_PIPE_NAME) {
        if !env_pipe.trim().is_empty() {
            cfg.pipe_name = normalize_windows_pipe_name(&env_pipe)?;
        }
    }
    if let Ok(env_listen) = env::var(ENV_WS_LISTEN) {
        if !env_listen.trim().is_empty() {
            cfg.listen_addr = env_listen.trim().to_string();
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
            "--pipe" => {
                let val = iter.next().ok_or("missing value for --pipe")?;
                cfg.pipe_name = normalize_windows_pipe_name(&val)?;
            }
            "--listen" => {
                let val = iter.next().ok_or("missing value for --listen")?;
                cfg.listen_addr = val.trim().to_string();
            }
            "--token" => {
                let val = iter.next().ok_or("missing value for --token")?;
                let trimmed = val.trim().to_string();
                cfg.token = if trimmed.is_empty() { None } else { Some(trimmed) };
            }
            _ => {
                if let Some(val) = arg.strip_prefix("--pipe=") {
                    cfg.pipe_name = normalize_windows_pipe_name(val)?;
                } else if let Some(val) = arg.strip_prefix("--listen=") {
                    cfg.listen_addr = val.trim().to_string();
                } else if let Some(val) = arg.strip_prefix("--token=") {
                    let trimmed = val.trim().to_string();
                    cfg.token = if trimmed.is_empty() { None } else { Some(trimmed) };
                } else {
                    return Err(format!("unknown argument: {arg}\n\n{}", usage_text()));
                }
            }
        }
    }

    if !is_loopback_listen_addr(&cfg.listen_addr) && cfg.token.as_deref().unwrap_or("").is_empty() {
        return Err(format!(
            "Refusing to listen on non-loopback address {} without --token (or {ENV_WS_TOKEN})",
            cfg.listen_addr
        ));
    }

    Ok(cfg)
}

pub async fn run_server(cfg: ServerConfig) -> Result<(), String> {
    let relay = BrowserRelay::new();
    let listener = TcpListener::bind(&cfg.listen_addr)
        .await
        .map_err(|e| format!("failed to bind WebSocket server on {}: {e}", cfg.listen_addr))?;
    let local_addr: SocketAddr = listener
        .local_addr()
        .map_err(|e| format!("failed to read local listen address: {e}"))?;

    #[cfg(windows)]
    let first_pipe = pipe_server::bind_named_pipe(&cfg.pipe_name)
        .map_err(|e| format!("failed to bind Windows Named Pipe {}: {e}", cfg.pipe_name))?;

    let shutdown = CancellationToken::new();
    let ws_state = WsServerState {
        relay: relay.clone(),
        token: cfg.token.clone(),
        allow_any_origin: cfg.allow_any_origin,
    };

    eprintln!("[browser-mcp] Named Pipe listening on {}", cfg.pipe_name);
    eprintln!(
        "[browser-mcp] Extension WebSocket listening on ws://{local_addr}{WS_EXTENSION_PATH}"
    );
    eprintln!("[browser-mcp] Status endpoint: http://{local_addr}{HTTP_STATUS_PATH}");
    if cfg.token.is_some() {
        eprintln!("[browser-mcp] Gateway token authentication: ENABLED");
    }

    let sig_token = shutdown.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            eprintln!("[browser-mcp] Ctrl+C received, shutting down...");
            sig_token.cancel();
        }
    });

    let ws_shutdown = shutdown.clone();
    let ws_task = tokio::spawn(async move { serve_ws(ws_state, listener, ws_shutdown).await });

    #[cfg(windows)]
    let pipe_res = pipe_server::serve_named_pipe_on_first_instance(
        relay,
        cfg.pipe_name,
        first_pipe,
        shutdown.clone(),
    )
    .await;

    #[cfg(not(windows))]
    let pipe_res: std::io::Result<()> = Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Windows Named Pipe is only supported on Windows",
    ));

    shutdown.cancel();
    let ws_res = ws_task
        .await
        .map_err(|e| format!("WebSocket server task panicked: {e}"))?;

    if let Err(e) = pipe_res {
        return Err(format!("Named Pipe server error: {e}"));
    }
    if let Err(e) = ws_res {
        return Err(format!("WebSocket server error: {e}"));
    }
    Ok(())
}

pub fn make_relay() -> Arc<BrowserRelay> {
    BrowserRelay::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_args_validates_flags_and_non_loopback_token_rule() {
        let def = parse_args(std::iter::empty::<&str>()).unwrap();
        assert_eq!(def.pipe_name, DEFAULT_PIPE_NAME);
        assert_eq!(def.listen_addr, DEFAULT_WS_LISTEN);
        assert!(def.token.is_none());
        assert!(!def.allow_any_origin);

        let custom = parse_args([
            "--pipe=custom-pipe",
            "--listen=0.0.0.0:19230",
            "--token=my-secret",
            "--allow-any-origin",
        ])
        .unwrap();
        assert_eq!(custom.pipe_name, r"\\.\pipe\custom-pipe");
        assert_eq!(custom.listen_addr, "0.0.0.0:19230");
        assert_eq!(custom.token.as_deref(), Some("my-secret"));
        assert!(custom.allow_any_origin);

        assert!(parse_args(["--listen", "0.0.0.0:19230"]).is_err());
        assert!(parse_args(["--unknown-flag"]).is_err());
    }
}
