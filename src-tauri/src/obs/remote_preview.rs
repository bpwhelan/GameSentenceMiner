//! Serve one OBS Browser Source on loopback. The URL expires with this stream.
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

pub(super) async fn connect(listener: &TcpListener, token: &str) -> Option<TcpStream> {
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let (mut socket, _) = listener.accept().await.ok()?;
            // Chromium may preconnect an idle socket before issuing its actual request.
            if tokio::time::timeout(Duration::from_millis(300), socket.readable()).await.is_err() { continue; }
            let mut request = BufReader::new((&mut socket).take(8192));
            let mut line = String::new();
            let mut path = String::new();
            let read = async {
                if request.read_line(&mut line).await? == 0 { return Ok(false); }
                if let Some(p) = line.strip_prefix("GET ").and_then(|r| r.split_once(' ')) {
                    path = p.0.to_owned();
                }
                loop {
                    line.clear();
                    if request.read_line(&mut line).await? == 0 { return Ok(false); }
                    if line == "\r\n" { return Ok::<_,std::io::Error>(true); }
                }
            };
            if !matches!(tokio::time::timeout(Duration::from_secs(1),read).await,Ok(Ok(true))) { continue; }
            let Some(route) = path.strip_prefix(&format!("/{token}/")) else {
                let _ = socket.write_all(b"HTTP/1.0 404 Not Found\r\n\r\n").await;
                continue;
            };
            match route {
                "" => {
                    let html = include_bytes!("remote_preview.html");
                    let header = format!("HTTP/1.0 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\n\r\n", html.len());
                    if socket.write_all(header.as_bytes()).await.is_ok() {
                        let _ = socket.write_all(html).await;
                    }
                }
                "media" => {
                    socket.write_all(b"HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n").await.ok()?;
                    return Some(socket);
                }
                "fallback" => {
                    let _ = socket.write_all(b"HTTP/1.0 204 No Content\r\n\r\n").await;
                    return None;
                }
                _ => { let _ = socket.write_all(b"HTTP/1.0 404 Not Found\r\n\r\n").await; }
            }
        }
    }).await.ok().flatten()
}
