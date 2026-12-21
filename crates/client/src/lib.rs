use std::env;
use std::io;
use std::time::Duration;

use browser_mcp_protocol::{
    normalize_windows_pipe_name, DEFAULT_PIPE_NAME, DEFAULT_PROTOCOL_VERSION, ENV_PIPE_NAME,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 3000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientMode {
    Bridge,
    Check,
    ListTools { json: bool },
    Help,
    Version,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientConfig {
    pub pipe_override: Option<String>,
    pub connect_timeout: Duration,
    pub mode: ClientMode,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            pipe_override: None,
            connect_timeout: Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
            mode: ClientMode::Bridge,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeToolInfo {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerProbeResult {
    pub pipe_name: String,
    pub protocol_version: Option<String>,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub tools: Vec<ProbeToolInfo>,
}

pub fn usage_text() -> &'static str {
    "Browser MCP Client (Windows Named Pipe <-> MCP stdio bridge; supports concurrent sessions)\n\
     \n\
     Usage:\n\
       browser-mcp-client [OPTIONS]\n\
     \n\
     Options:\n\
       --pipe <name>                 Override Named Pipe path or name (default: \\\\.\\pipe\\browser-mcp)\n\
       --connect-timeout-ms <ms>     Retry budget when pipe is temporarily busy (default: 3000)\n\
       --check                       Connect, initialize MCP session, and print server summary\n\
       --list-tools                  Connect and list tools exposed by browser-mcp-server\n\
       --json                        Output --list-tools as JSON\n\
       -V, --version                 Print version and exit\n\
       -h, --help                    Print this help and exit\n\
     \n\
     Environment:\n\
       BROWSER_MCP_PIPE              Override Named Pipe path or name"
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
            "--connect-timeout-ms" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "missing value for --connect-timeout-ms".to_string())?;
                let ms = value
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --connect-timeout-ms value: {value}"))?;
                config.connect_timeout = Duration::from_millis(ms);
            }
            _ => {
                if let Some(value) = arg.strip_prefix("--pipe=") {
                    config.pipe_override = Some(value.to_string());
                } else if let Some(value) = arg.strip_prefix("--connect-timeout-ms=") {
                    let ms = value
                        .parse::<u64>()
                        .map_err(|_| format!("invalid --connect-timeout-ms value: {value}"))?;
                    config.connect_timeout = Duration::from_millis(ms);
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
        ClientMode::Bridge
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

#[cfg(windows)]
pub async fn connect_named_pipe(
    pipe_name: &str,
    timeout: Duration,
) -> Result<tokio::net::windows::named_pipe::NamedPipeClient, String> {
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const ERROR_PIPE_BUSY: i32 = 231;

    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        match ClientOptions::new().open(pipe_name) {
            Ok(client) => return Ok(client),
            Err(error) if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND) => {
                return Err(format!(
                    "Cannot connect to Browser MCP server at {pipe_name}. Please start browser-mcp-server first."
                ));
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(format!(
                        "Timed out waiting for busy Named Pipe {pipe_name} after {} ms.",
                        timeout.as_millis()
                    ));
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => {
                return Err(format!(
                    "Failed to connect to Browser MCP Named Pipe {pipe_name}: {error}"
                ));
            }
        }
    }
}

#[cfg(not(windows))]
pub async fn connect_named_pipe(
    _pipe_name: &str,
    _timeout: Duration,
) -> Result<tokio::io::DuplexStream, String> {
    Err("Windows Named Pipe IPC is only supported on Windows".to_string())
}

async fn pump_and_flush<R, W>(mut reader: R, mut writer: W) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return Ok(());
        }
        writer.write_all(&buffer[..count]).await?;
        writer.flush().await?;
    }
}

/// Bridges an MCP stdio stream pair with a bidirectional Named Pipe transport.
pub async fn bridge_streams<R, W, S>(input: R, mut output: W, transport: S) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (pipe_read, mut pipe_write) = tokio::io::split(transport);
    let mut stdin_to_pipe = Box::pin(pump_and_flush(input, &mut pipe_write));
    let mut pipe_to_stdout = Box::pin(pump_and_flush(pipe_read, &mut output));

    tokio::select! {
        stdin_res = &mut stdin_to_pipe => {
            stdin_res?;
            drop(stdin_to_pipe);
            let _ = pipe_write.shutdown().await;
            let _ = tokio::time::timeout(Duration::from_millis(500), pipe_to_stdout).await;
            Ok(())
        }
        pipe_res = &mut pipe_to_stdout => {
            pipe_res?;
            Ok(())
        }
    }
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &Value,
) -> Result<(), String> {
    let mut line = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    line.push(b'\n');
    writer
        .write_all(&line)
        .await
        .map_err(|e| format!("failed to write MCP request: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("failed to flush MCP request: {e}"))?;
    Ok(())
}

async fn read_json_response_for_id<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    expected_id: u64,
) -> Result<Value, String> {
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("failed to read MCP response: {e}"))?;
        if bytes == 0 {
            return Err("Browser MCP server closed the connection before responding".to_string());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let message: Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("invalid JSON-RPC response from server: {e}"))?;
        if message.get("id").and_then(Value::as_u64) != Some(expected_id) {
            continue;
        }
        if let Some(error) = message.get("error") {
            return Err(format!("MCP server returned error for request {expected_id}: {error}"));
        }
        return message
            .get("result")
            .cloned()
            .ok_or_else(|| format!("MCP response {expected_id} missing result field"));
    }
}

pub async fn probe_mcp_stream<S>(
    stream: S,
    pipe_name: String,
) -> Result<ServerProbeResult, String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);

    write_json_line(
        &mut write_half,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": DEFAULT_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": "browser-mcp-client",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }
        }),
    )
    .await?;

    let init_result = tokio::time::timeout(
        Duration::from_secs(5),
        read_json_response_for_id(&mut reader, 1),
    )
    .await
    .map_err(|_| "Timed out waiting for MCP initialize response".to_string())??;

    write_json_line(
        &mut write_half,
        &json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
    )
    .await?;

    write_json_line(
        &mut write_half,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        }),
    )
    .await?;

    let tools_result = tokio::time::timeout(
        Duration::from_secs(5),
        read_json_response_for_id(&mut reader, 2),
    )
    .await
    .map_err(|_| "Timed out waiting for MCP tools/list response".to_string())??;

    let tools = tools_result
        .get("tools")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?.to_string();
                    let description = item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    Some(ProbeToolInfo { name, description })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    Ok(ServerProbeResult {
        pipe_name,
        protocol_version: init_result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .map(str::to_string),
        server_name: init_result
            .get("serverInfo")
            .and_then(|s| s.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string),
        server_version: init_result
            .get("serverInfo")
            .and_then(|s| s.get("version"))
            .and_then(Value::as_str)
            .map(str::to_string),
        tools,
    })
}

pub async fn run_client(config: ClientConfig) -> Result<(), String> {
    let env_pipe = env::var(ENV_PIPE_NAME).ok();
    let pipe_name = resolve_pipe_name(config.pipe_override.as_deref(), env_pipe.as_deref())?;
    let pipe = connect_named_pipe(&pipe_name, config.connect_timeout).await?;

    match config.mode {
        ClientMode::Bridge => bridge_streams(tokio::io::stdin(), tokio::io::stdout(), pipe)
            .await
            .map_err(|e| format!("MCP bridge error: {e}")),
        ClientMode::Check => {
            let probe = probe_mcp_stream(pipe, pipe_name).await?;
            println!("Browser MCP IPC check succeeded.");
            println!("Pipe: {}", probe.pipe_name);
            if let (Some(name), Some(ver)) = (&probe.server_name, &probe.server_version) {
                println!("Server: {name} v{ver}");
            }
            if let Some(proto) = &probe.protocol_version {
                println!("MCP protocolVersion: {proto}");
            }
            println!("Exposed tools ({}):", probe.tools.len());
            for t in &probe.tools {
                println!("  - {}", t.name);
            }
            Ok(())
        }
        ClientMode::ListTools { json: as_json } => {
            let probe = probe_mcp_stream(pipe, pipe_name).await?;
            if as_json {
                let out = serde_json::to_string_pretty(&probe).map_err(|e| e.to_string())?;
                println!("{out}");
            } else {
                for t in &probe.tools {
                    println!("{}", t.name);
                }
            }
            Ok(())
        }
        ClientMode::Help | ClientMode::Version => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_flags_and_modes() {
        let bridge = parse_args(["--pipe", "my-pipe", "--connect-timeout-ms=1500"]).unwrap();
        assert_eq!(bridge.mode, ClientMode::Bridge);
        assert_eq!(bridge.pipe_override.as_deref(), Some("my-pipe"));
        assert_eq!(bridge.connect_timeout, Duration::from_millis(1500));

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
    async fn bridge_streams_relays_both_directions() {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (stdin_w, stdin_r) = tokio::io::duplex(4096);
        let (stdout_w, stdout_r) = tokio::io::duplex(4096);

        let bridge = tokio::spawn(bridge_streams(stdin_r, stdout_w, client_io));

        let server = tokio::spawn(async move {
            let (sr, mut sw) = tokio::io::split(server_io);
            let mut reader = BufReader::new(sr);
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            assert!(n > 0);
            assert_eq!(line.trim(), r#"{"id":1,"method":"ping"}"#);
            sw.write_all(b"{\"id\":1,\"result\":{}}\n").await.unwrap();
            sw.flush().await.unwrap();
        });

        let mut stdin_w = stdin_w;
        stdin_w
            .write_all(b"{\"id\":1,\"method\":\"ping\"}\n")
            .await
            .unwrap();
        stdin_w.flush().await.unwrap();

        let mut stdout_reader = BufReader::new(stdout_r);
        let mut reply = String::new();
        stdout_reader.read_line(&mut reply).await.unwrap();
        assert_eq!(reply.trim(), r#"{"id":1,"result":{}}"#);

        drop(stdin_w);
        bridge.await.unwrap().unwrap();
        server.await.unwrap();
    }
}
