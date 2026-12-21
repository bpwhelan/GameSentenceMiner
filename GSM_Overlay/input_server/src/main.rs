use clap::Parser;
use gsm_overlay_server::{emit_input_server_ready, start_standalone, ServerConfig};
use tracing::error;

/// GSM shared input and high-performance services host (Rust)
///
/// Gamepad capability is the baseline, with configurable Windows listeners.
/// Keyboard/mouse input and tokenizer backends are leased by connected clients.
#[derive(Parser, Debug)]
#[command(author, version, about)]
struct Args {
    /// Bind address, e.g. 127.0.0.1
    #[arg(long, default_value = "127.0.0.1")]
    host: String,

    /// Port for the websocket server. Use 0 to let the OS choose an available port.
    #[arg(long, default_value_t = 0)]
    port: u16,

    /// Optional baseline capabilities to enable before clients connect.
    /// Gamepad capability is always available; its Windows listeners are configurable.
    #[arg(long = "enable", value_delimiter = ',')]
    enable_features: Vec<String>,
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let _ = tracing_subscriber::fmt()
        .with_target(false)
        .with_writer(std::io::stderr)
        .try_init();
    let args = Args::parse();
    let config = ServerConfig {
        host: args.host,
        port: args.port,
        enable_features: args.enable_features,
        gamepad_settings_path: None,
    };
    let (handle, shutdown) = match start_standalone(config).await {
        Ok(started) => started,
        Err(err) => {
            error!("failed to start input server: {err}");
            std::process::exit(1);
        }
    };
    emit_input_server_ready(handle.addr());
    if let Some(shutdown) = shutdown {
        let _ = shutdown.await;
        handle.shutdown_async().await;
    } else {
        std::future::pending::<()>().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_server_uses_an_os_selected_port_by_default() {
        let args = Args::try_parse_from(["gsm_overlay_server"]).unwrap();
        assert_eq!(args.port, 0);
    }
}
