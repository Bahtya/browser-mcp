pub mod image_util;
pub mod mcp;
pub mod pipe_hub;
pub mod recorder;
pub mod relay;
pub mod tools;

use std::env;
use std::io;
use std::sync::Arc;

use browser_mcp_protocol::{normalize_windows_pipe_name, DEFAULT_PIPE_NAME, ENV_PIPE_NAME};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::mcp::handle_mcp_message;
use crate::relay::BrowserRelay;
use crate::tools::browser_one_tool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientMode {
    Serve,
    Check,
    ListTools { json: bool },
    Help,
    Version,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientConfig {
    pub pipe_override: Option<String>,
    pub mode: ClientMode,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            pipe_override: None,
            mode: ClientMode::Serve,
        }
    }
}

pub fn usage_text() -> &'static str {
    "Browser MCP Client Hub (MCP stdio server <-> Windows Named Pipe hub for N browser-mcp-server nodes)\n\
     \n\
     Usage:\n\
       browser-mcp-client [OPTIONS]\n\
     \n\
     Options:\n\
       --pipe <name>     Override Windows Named Pipe path or name (default: \\\\.\\pipe\\browser-mcp)\n\
       --check           Verify hub configuration and print summary\n\
       --list-tools      Print MCP tools exposed by browser-mcp-client\n\
       --json            Output --list-tools as JSON\n\
       -V, --version     Print version and exit\n\
       -h, --help        Print this help and exit\n\
     \n\
     Environment:\n\
       BROWSER_MCP_PIPE  Override Named Pipe path or name"
}

pub fn parse_args<I, S>(args: I) -> Result<ClientConfig, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut config = ClientConfig::default();
    let mut check = false;
    let mut list_tools = false;
    let mut json_output = false;
    let mut iter = args.into_iter().map(Into::into);

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                config.mode = ClientMode::Help;
                return Ok(config);
            }
            "-V" | "--version" => {
                config.mode = ClientMode::Version;
                return Ok(config);
            }
            "--check" => check = true,
            "--list-tools" => list_tools = true,
            "--json" => json_output = true,
            "--pipe" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "missing value for --pipe".to_string())?;
                config.pipe_override = Some(value);
            }
            _ => {
                if let Some(value) = arg.strip_prefix("--pipe=") {
                    config.pipe_override = Some(value.to_string());
                } else {
                    return Err(format!("unknown argument: {arg}\n\n{}", usage_text()));
                }
            }
        }
    }

    if check && list_tools {
        return Err("cannot combine --check and --list-tools".to_string());
    }
    if json_output && !list_tools {
        return Err("--json can only be used together with --list-tools".to_string());
    }

    config.mode = if check {
        ClientMode::Check
    } else if list_tools {
        ClientMode::ListTools { json: json_output }
    } else {
        ClientMode::Serve
    };
    Ok(config)
}

pub fn resolve_pipe_name(
    pipe_override: Option<&str>,
    env_pipe: Option<&str>,
) -> Result<String, String> {
    if let Some(raw) = pipe_override.map(str::trim).filter(|v| !v.is_empty()) {
        return normalize_windows_pipe_name(raw);
    }
    if let Some(raw) = env_pipe.map(str::trim).filter(|v| !v.is_empty()) {
        return normalize_windows_pipe_name(raw);
    }
    Ok(DEFAULT_PIPE_NAME.to_string())
}

pub async fn serve_mcp_stdio_stream<R, W>(
    input: R,
    output: W,
    relay: Arc<BrowserRelay>,
    session_id: &str,
    shutdown: CancellationToken,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    relay.register_session(session_id);
    let writer = Arc::new(Mutex::new(output));
    let mut reader = BufReader::new(input);
    let mut line = String::new();
    let mut tasks = JoinSet::new();

    loop {
        while tasks.try_join_next().is_some() {}
        line.clear();

        let bytes = tokio::select! {
            _ = shutdown.cancelled() => break,
            res = reader.read_line(&mut line) => res?,
        };

        if bytes == 0 {
            break;
        }

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req_line = trimmed.to_string();
        let relay = relay.clone();
        let session = session_id.to_string();
        let writer = writer.clone();

        tasks.spawn(async move {
            if let Some(resp) = handle_mcp_message(&relay, &session, &req_line).await {
                let mut w = writer.lock().await;
                if w.write_all(resp.as_bytes()).await.is_ok()
                    && w.write_all(b"\n").await.is_ok()
                {
                    let _ = w.flush().await;
                }
            }
        });
    }

    while tasks.join_next().await.is_some() {}
    relay.cleanup_session(session_id);
    Ok(())
}

pub async fn run_client(config: ClientConfig) -> Result<(), String> {
    let env_pipe = env::var(ENV_PIPE_NAME).ok();
    let pipe_name = resolve_pipe_name(config.pipe_override.as_deref(), env_pipe.as_deref())?;

    match config.mode {
        ClientMode::Serve => {
            let relay = BrowserRelay::new();

            #[cfg(windows)]
            let first_pipe = pipe_hub::bind_named_pipe(&pipe_name)
                .map_err(|e| format!("failed to bind Windows Named Pipe hub {pipe_name}: {e}"))?;

            let shutdown = CancellationToken::new();
            let sig_token = shutdown.clone();
            tokio::spawn(async move {
                if tokio::signal::ctrl_c().await.is_ok() {
                    sig_token.cancel();
                }
            });

            eprintln!("[browser-mcp-hub] Named Pipe hub listening on {pipe_name}");
            eprintln!("[browser-mcp-hub] MCP stdio ready (waiting for browser-mcp-server nodes)");

            #[cfg(windows)]
            let hub_task = {
                let hub_relay = relay.clone();
                let hub_pipe = pipe_name.clone();
                let hub_shutdown = shutdown.clone();
                tokio::spawn(async move {
                    pipe_hub::serve_named_pipe_hub(hub_relay, hub_pipe, first_pipe, hub_shutdown)
                        .await
                })
            };

            #[cfg(not(windows))]
            return Err("Windows Named Pipe IPC is only supported on Windows".to_string());

            let stdio_res = serve_mcp_stdio_stream(
                tokio::io::stdin(),
                tokio::io::stdout(),
                relay,
                "mcp-stdio",
                shutdown.clone(),
            )
            .await;

            shutdown.cancel();

            #[cfg(windows)]
            {
                let hub_res = hub_task
                    .await
                    .map_err(|e| format!("Named Pipe hub task panicked: {e}"))?;
                if let Err(e) = hub_res {
                    return Err(format!("Named Pipe hub error: {e}"));
                }
            }

            stdio_res.map_err(|e| format!("MCP stdio error: {e}"))
        }
        ClientMode::Check => {
            let tool = browser_one_tool();
            println!("Browser MCP client hub configuration OK.");
            println!("Hub Named Pipe: {pipe_name}");
            println!(
                "Server: browser-mcp v{} (role=hub, tools=1 [{}])",
                env!("CARGO_PKG_VERSION"),
                tool["name"].as_str().unwrap_or("browser")
            );
            Ok(())
        }
        ClientMode::ListTools { json: as_json } => {
            let tool = browser_one_tool();
            if as_json {
                let payload = json!({
                    "pipe_name": pipe_name,
                    "server_name": "browser-mcp",
                    "server_version": env!("CARGO_PKG_VERSION"),
                    "tools": [{
                        "name": tool["name"],
                        "description": tool["description"],
                    }],
                });
                let out = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
                println!("{out}");
            } else {
                println!("{}", tool["name"].as_str().unwrap_or("browser"));
            }
            Ok(())
        }
        ClientMode::Help | ClientMode::Version => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn parses_cli_flags_and_modes() {
        let serve = parse_args(["--pipe", "my-hub"]).unwrap();
        assert_eq!(serve.mode, ClientMode::Serve);
        assert_eq!(serve.pipe_override.as_deref(), Some("my-hub"));

        let check = parse_args(["--check"]).unwrap();
        assert_eq!(check.mode, ClientMode::Check);

        let list = parse_args(["--list-tools", "--json"]).unwrap();
        assert_eq!(list.mode, ClientMode::ListTools { json: true });

        assert!(parse_args(["--check", "--list-tools"]).is_err());
        assert!(parse_args(["--json"]).is_err());
    }

    #[test]
    fn resolves_pipe_name_precedence() {
        assert_eq!(
            resolve_pipe_name(Some("cli-pipe"), Some("env-pipe")).unwrap(),
            r"\\.\pipe\cli-pipe"
        );
        assert_eq!(
            resolve_pipe_name(None, Some("env-pipe")).unwrap(),
            r"\\.\pipe\env-pipe"
        );
        assert_eq!(
            resolve_pipe_name(None, None).unwrap(),
            r"\\.\pipe\browser-mcp"
        );
    }

    #[tokio::test]
    async fn stdio_stream_serves_mcp_initialize_and_cleans_up_session() {
        let relay = BrowserRelay::new();
        let (in_w, in_r) = tokio::io::duplex(4096);
        let (out_w, out_r) = tokio::io::duplex(4096);
        let shutdown = CancellationToken::new();

        let task = tokio::spawn({
            let relay = relay.clone();
            let shutdown = shutdown.clone();
            async move { serve_mcp_stdio_stream(in_r, out_w, relay, "mcp-stdio", shutdown).await }
        });

        let mut in_w = in_w;
        in_w.write_all(
            b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\"}}\n",
        )
        .await
        .unwrap();
        in_w.flush().await.unwrap();

        let mut reader = BufReader::new(out_r);
        let mut reply = String::new();
        reader.read_line(&mut reply).await.unwrap();
        let v: Value = serde_json::from_str(reply.trim()).unwrap();
        assert_eq!(v["id"], 1);
        assert_eq!(v["result"]["serverInfo"]["name"], "browser-mcp");

        assert_eq!(relay.active_sessions(), vec!["mcp-stdio"]);
        drop(in_w);
        task.await.unwrap().unwrap();
        assert!(relay.active_sessions().is_empty());
    }
}
