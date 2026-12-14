use std::sync::Arc;
use std::time::Duration;

use browser_mcp_protocol::HubToNodeMessage;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::node_relay::NodeRelay;

pub async fn run_node_stream<S>(
    stream: S,
    relay: Arc<NodeRelay>,
    shutdown: CancellationToken,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    relay.set_hub_sender(Some(tx));
    relay.send_hub_message(&relay.hello_payload());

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

        if let Ok(msg) = serde_json::from_str::<HubToNodeMessage>(trimmed) {
            relay.dispatch_hub_message(msg);
        }
    }

    relay.set_hub_sender(None);
    writer.abort();
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use tokio::net::windows::named_pipe::ClientOptions;

    pub async fn run_named_pipe_client_loop(
        relay: Arc<NodeRelay>,
        pipe_name: String,
        shutdown: CancellationToken,
    ) {
        let mut backoff_ms: u64 = 250;
        let mut logged_waiting = false;

        while !shutdown.is_cancelled() {
            match ClientOptions::new().open(&pipe_name) {
                Ok(client) => {
                    backoff_ms = 250;
                    logged_waiting = false;
                    run_node_stream(client, relay.clone(), shutdown.clone()).await;
                    if shutdown.is_cancelled() {
                        break;
                    }
                    eprintln!(
                        "[browser-mcp-node] Hub connection closed; reconnecting to {pipe_name}..."
                    );
                }
                Err(_) => {
                    if !logged_waiting {
                        eprintln!(
                            "[browser-mcp-node] Waiting for browser-mcp-client hub on {pipe_name}..."
                        );
                        logged_waiting = true;
                    }
                }
            }

            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
            }
            backoff_ms = (backoff_ms * 2).min(2000);
        }
    }
}

#[cfg(windows)]
pub use windows_impl::run_named_pipe_client_loop;

#[cfg(not(windows))]
pub async fn run_named_pipe_client_loop(
    _relay: Arc<NodeRelay>,
    _pipe_name: String,
    _shutdown: CancellationToken,
) {
}
