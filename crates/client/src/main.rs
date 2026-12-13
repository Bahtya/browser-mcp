use std::env;
use std::process;

use browser_mcp_client::{parse_args, run_client, usage_text, ClientMode};

#[tokio::main]
async fn main() {
    let config = match parse_args(env::args().skip(1)) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("{err}");
            process::exit(2);
        }
    };

    match config.mode {
        ClientMode::Help => {
            println!("{}", usage_text());
        }
        ClientMode::Version => {
            println!("browser-mcp-client {}", env!("CARGO_PKG_VERSION"));
        }
        _ => {
            if let Err(err) = run_client(config).await {
                eprintln!("{err}");
                process::exit(1);
            }
        }
    }
}
