//! Paired with OfflineSmoke instrumentation on a disposable Android emulator.
use gsm_runtime::remote_capture::{self as wire, Request};
use serde_json::json;
use std::time::Duration;
use tokio::{io::BufReader, net::TcpListener};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("gsm.db");
    let db = gsm_db::open_profile(&path, "ja")?;
    let history = gsm_history::History::default();
    let listener = TcpListener::bind(("127.0.0.1", 17401)).await?;
    println!("Waiting for Android on loopback port 17401");
    let mut approved = None;
    let mut disconnect = true;
    loop {
        let (sock, _) = tokio::time::timeout(Duration::from_secs(90), listener.accept()).await??;
        let mut socket = BufReader::new(sock);
        let (device, request) = wire::request(&mut socket).await?;
        let result = match request {
            Request::Pair(_) if approved.is_none() => {
                approved = Some(device);
                json!({"paired":true})
            }
            _ if approved.as_ref() != Some(&device) => return Err("Unpaired test device".into()),
            Request::HistoryGames => history.mobile_games(&path)?,
            Request::HistoryCreate { library, title } => {
                history.mobile_create_game(&path, &library, &title)?
            }
            Request::HistoryUpload(batch) => {
                let reply = history.mobile_upload(
                    &path,
                    &device,
                    &serde_json::from_value(batch)?,
                    &json!({}),
                )?;
                if disconnect {
                    assert_eq!(reply["inserted"].as_array().unwrap().len(), 1);
                    disconnect = false;
                    continue;
                }
                assert_eq!(reply["inserted"], json!([]));
                wire::reply(socket.get_mut(), Ok(reply)).await?;
                assert_eq!(
                    db.query_row("SELECT count(*) FROM game_lines", [], |r| r
                        .get::<_, i64>(0))?,
                    1
                );
                println!("Signed retry acknowledged with one committed line.");
                return Ok(());
            }
            _ => return Err("Unexpected fixture request".into()),
        };
        wire::reply(socket.get_mut(), Ok(result)).await?;
    }
}
