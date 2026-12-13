use std::env;
use std::process;

use browser_mcp_server::{parse_args, run_server, usage_text};

#[tokio::main]
async fn main() {
    let cfg = match parse_args(env::args().skip(1)) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("{err}");
            process::exit(2);
        }
    };

    if cfg.help {
        println!("{}", usage_text());
        return;
    }
    if cfg.version {
        println!("browser-mcp-server {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    if let Err(err) = run_server(cfg).await {
        eprintln!("{err}");
        process::exit(1);
    }
}
