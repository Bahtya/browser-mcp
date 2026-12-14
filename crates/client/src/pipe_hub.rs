use std::io;
use std::sync::Arc;

use browser_mcp_protocol::NodeToHubMessage;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::relay::BrowserRelay;

pub async fn serve_node_stream<S>(
    stream: S,
    relay: Arc<BrowserRelay>,
    shutdown: CancellationToken,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    let writer_shutdown = shutdown.clone();
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = writer_shutdown.cancelled() => break,
                maybe = rx.recv() => {
                    let Some(line) = maybe else { break };
                    if write_half.write_all(line.as_bytes()).await.is_err()
                        || write_half.write_all(b"\n").await.is_err()
                        || write_half.flush().await.is_err()
                    {
                        break;
                    }
                }
            }
        }
    });

    let mut line = String::new();
    let mut node_id: Option<String> = None;

    loop {
        line.clear();
        let bytes = tokio::select! {
            _ = shutdown.cancelled() => break,
            res = reader.read_line(&mut line) => match res {
                Ok(n) => n,
                Err(_) => break,
            }
        };

        if bytes == 0 {
            break;
        }

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let Ok(msg) = serde_json::from_str::<NodeToHubMessage>(trimmed) else {
            continue;
        };

        match msg {
            NodeToHubMessage::NodeHello {
                node_name,
                ws_addr,
                version,
                browsers,
            } => {
                if node_id.is_none() {
                    let conn = relay.add_node(node_name, ws_addr, version, browsers, tx.clone());
                    eprintln!(
                        "[browser-mcp-hub] node {} ({}, ws://{}) connected",
                        conn.id, conn.node_name, conn.ws_addr
                    );
                    node_id = Some(conn.id.clone());
                } else if let Some(id) = &node_id {
                    relay.update_node_browsers(id, browsers);
                }
            }
            NodeToHubMessage::BrowsersUpdate { browsers } => {
                if let Some(id) = &node_id {
                    relay.update_node_browsers(id, browsers);
                }
            }
            NodeToHubMessage::ToolResult { id, result } => {
                relay.resolve_answer(&id, result);
            }
            NodeToHubMessage::Pong => {}
        }
    }

    if let Some(id) = node_id {
        relay.remove_node(&id);
        eprintln!("[browser-mcp-hub] node {id} disconnected");
    }
    writer.abort();
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    pub fn bind_named_pipe(pipe_name: &str) -> io::Result<NamedPipeServer> {
        ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(pipe_name)
    }

    fn create_next_named_pipe(pipe_name: &str) -> io::Result<NamedPipeServer> {
        ServerOptions::new()
            .first_pipe_instance(false)
            .reject_remote_clients(true)
            .create(pipe_name)
    }

    pub async fn serve_named_pipe_hub(
        relay: Arc<BrowserRelay>,
        pipe_name: String,
        first_instance: NamedPipeServer,
        shutdown: CancellationToken,
    ) -> io::Result<()> {
        let mut current = first_instance;
        let mut node_tasks = JoinSet::new();

        let loop_result: io::Result<()> = loop {
            while node_tasks.try_join_next().is_some() {}

            tokio::select! {
                _ = shutdown.cancelled() => break Ok(()),
                res = current.connect() => {
                    if let Err(err) = res {
                        break Err(err);
                    }
                }
            }

            let connected = current;
            current = match create_next_named_pipe(&pipe_name) {
                Ok(next) => next,
                Err(err) => break Err(err),
            };

            let node_relay = relay.clone();
            let node_shutdown = shutdown.clone();
            node_tasks.spawn(async move {
                serve_node_stream(connected, node_relay, node_shutdown).await;
            });
        };

        while node_tasks.join_next().await.is_some() {}
        loop_result
    }
}

#[cfg(windows)]
pub use windows_impl::{bind_named_pipe, serve_named_pipe_hub};

#[cfg(not(windows))]
pub async fn serve_named_pipe_hub(
    _relay: Arc<BrowserRelay>,
    _pipe_name: String,
    _shutdown: CancellationToken,
) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Windows Named Pipe IPC is only supported on Windows",
    ))
}
