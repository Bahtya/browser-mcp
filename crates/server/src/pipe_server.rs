use std::io;
use std::sync::Arc;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::mcp::handle_mcp_message;
use crate::relay::BrowserRelay;

pub async fn serve_stream_session<S>(
    stream: S,
    relay: Arc<BrowserRelay>,
    session_id: String,
    shutdown: CancellationToken,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    relay.register_session(&session_id);
    let (read_half, write_half) = tokio::io::split(stream);
    let writer = Arc::new(Mutex::new(write_half));
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    let mut tasks = JoinSet::new();

    loop {
        while tasks.try_join_next().is_some() {}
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

        let req_line = trimmed.to_string();
        let relay = relay.clone();
        let session = session_id.clone();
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
    relay.cleanup_session(&session_id);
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

    pub async fn serve_named_pipe_on_first_instance(
        relay: Arc<BrowserRelay>,
        pipe_name: String,
        first_instance: NamedPipeServer,
        shutdown: CancellationToken,
    ) -> io::Result<()> {
        let mut current = first_instance;
        let mut client_tasks = JoinSet::new();
        let mut seq: u64 = 0;

        let loop_result: io::Result<()> = loop {
            while client_tasks.try_join_next().is_some() {}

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

            seq += 1;
            let session_id = format!("pipe-{seq}");
            let client_relay = relay.clone();
            let client_shutdown = shutdown.clone();
            client_tasks.spawn(async move {
                serve_stream_session(connected, client_relay, session_id, client_shutdown).await;
            });
        };

        while client_tasks.join_next().await.is_some() {}
        loop_result
    }
}

#[cfg(windows)]
pub use windows_impl::{bind_named_pipe, serve_named_pipe_on_first_instance};

#[cfg(not(windows))]
pub async fn serve_named_pipe(
    _relay: Arc<BrowserRelay>,
    _pipe_name: String,
    _shutdown: CancellationToken,
) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Windows Named Pipe IPC is only supported on Windows",
    ))
}
