//! LAN capture v2. Each client signs a fresh challenge and the exact request. After the stream
//! acknowledgement the same TCP connection carries FLV or legacy fragmented MP4.
use base64::{engine::general_purpose::STANDARD, Engine};
use p256::{
    ecdsa::{signature::Verifier, Signature, VerifyingKey},
    pkcs8::DecodePublicKey,
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::{
    io::{
        AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt,
        BufReader,
    },
    net::TcpListener,
    time::timeout,
};

pub const PORT: u16 = 7279;
pub enum SnapshotMode {
    Latest,
    Fresh,
    Result(uuid::Uuid),
}
pub enum Request {
    Pair(String),
    HistoryGames,
    HistoryCreate { library: String, title: String },
    HistoryUpload(Value),
    MobileMine { mine: Value, image_bytes: usize, audio_bytes: usize, digest: [u8; 32] },
    Stream {
        scene: String,
        format: Format,
        portrait: bool,
    },
    Feed(String),
    Snapshot(String, SnapshotMode),
    Lookup(String),
    Dictionary(String),
    Mine {
        scene: String,
        line_id: String,
        text: String,
        term: String,
        reading: String,
        offset: usize,
        reader: String,
        index: usize,
    },
}

#[derive(Clone, Copy)]
pub enum Format {
    FragmentedMp4,
    Flv,
}

impl Format {
    pub fn demuxer(self) -> &'static str {
        match self {
            Self::FragmentedMp4 => "mov",
            Self::Flv => "flv",
        }
    }
}

async fn line(input: &mut (impl AsyncBufRead + Unpin), limit: u64) -> Result<Vec<u8>, String> {
    let mut line = Vec::new();
    timeout(
        Duration::from_secs(7),
        input.take(limit).read_until(b'\n', &mut line),
    )
    .await
    .map_err(|_| "Remote request timed out")?
    .map_err(|e| e.to_string())?;
    if line.pop() != Some(b'\n') {
        return Err("Incomplete remote request".into());
    }
    Ok(line)
}

pub async fn request<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut BufReader<S>,
) -> Result<(String, Request), String> {
    let header = line(socket, 128 * 1024).await?;
    let data: Value = serde_json::from_slice(&header).map_err(|_| "Invalid remote request")?;
    if data["v"] != 2 {
        return Err("Update GSM Remote and the desktop to use device approval".into());
    }
    let request = parse_action(&data)?;
    let key = data["publicKey"]
        .as_str()
        .and_then(|s| STANDARD.decode(s).ok())
        .and_then(|der| VerifyingKey::from_public_key_der(&der).ok())
        .ok_or("Invalid device key")?;
    let challenge = uuid::Uuid::new_v4().to_string();
    reply(socket.get_mut(), Ok(json!({"challenge":challenge}))).await?;
    let proof = STANDARD
        .decode(line(socket, 4096).await?)
        .map_err(|_| "Invalid device signature")?;
    let signature = Signature::from_der(&proof).map_err(|_| "Invalid device signature")?;
    let mut message = format!("GSM Remote v2\n{challenge}\n").into_bytes();
    message.extend_from_slice(&header);
    key.verify(&message, &signature)
        .map_err(|_| "Device signature did not match")?;
    Ok((
        STANDARD.encode(key.to_encoded_point(true).as_bytes()),
        request,
    ))
}

fn parse_action(data: &Value) -> Result<Request, String> {
    match data["action"].as_str() {
        Some("historyGames") => Ok(Request::HistoryGames),
        Some("historyCreate") => Ok(Request::HistoryCreate {
            library: data["library"].as_str().ok_or("Missing library")?.to_owned(),
            title: data["title"].as_str().ok_or("Missing title")?.to_owned(),
        }),
        Some("historyUpload") => Ok(Request::HistoryUpload(data["batch"].clone())),
        Some(action @ ("mobileMine" | "mobileMineStereo" | "mobileMineClip")) => {
            let stereo = action != "mobileMine";
            let size = |name: &str, max: u64| data[name].as_u64().filter(|n| *n <= max)
                .map(|n| n as usize).ok_or("Invalid mobile media length");
            let image_bytes = size("imageBytes", 1_900_000)?;
            let audio_bytes = size("audioBytes", if stereo { 60 * 48_000 * 4 } else { 60 * 16_000 * 2 })?;
            let digest = data["sha256"].as_str().and_then(|s| STANDARD.decode(s).ok())
                .and_then(|bytes| bytes.try_into().ok()).ok_or("Invalid mobile media digest")?;
            if audio_bytes % (if stereo { 4 } else { 2 }) != 0 { return Err("Invalid PCM16 length".into()); }
            let mut mine = data["mine"].as_object().cloned().ok_or("Invalid mobile selection")?;
            if action == "mobileMineClip" {
                let start = mine.get("audioStartMs").and_then(Value::as_i64).ok_or("Missing mobile clip clock")?;
                if (audio_bytes > 0 && !(1..=253402300799999).contains(&start)) || (audio_bytes == 0 && start != 0) {
                    return Err("Invalid mobile clip clock".into());
                }
            } else {
                mine.remove("audioStartMs");
            }
            mine.insert("stereo".into(), Value::Bool(stereo));
            Ok(Request::MobileMine { mine: Value::Object(mine), image_bytes, audio_bytes, digest })
        }
        Some("pair") => {
            let device = data["device"].as_str().unwrap_or_default().trim();
            if device.is_empty()
                || device.chars().count() > 80
                || !device
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')'))
            {
                return Err("Invalid device name".into());
            }
            Ok(Request::Pair(device.to_owned()))
        }
        Some("stream" | "feed" | "mine" | "snapshot") => {
            let game = data["game"].as_str().unwrap_or("").trim();
            if game.is_empty()
                || game.chars().count() > 80
                || game
                    .chars()
                    .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
            {
                return Err(
                    "Enter a game title of up to 80 characters without path punctuation".into(),
                );
            }
            let platform = match data.get("client").and_then(Value::as_str) {
                None | Some("android") => "Android",
                Some("steam-deck") => "Steam Deck",
                _ => return Err("Unknown remote client type".into()),
            };
            let scene = format!("{platform} - {game}");
            if data["action"] == "snapshot" {
                let mode = if let Some(id) = data.get("frameId") {
                    SnapshotMode::Result(id.as_str().and_then(|s| s.parse().ok()).ok_or("Invalid screenshot ID")?)
                } else if data["fresh"] == true {
                    SnapshotMode::Fresh
                } else {
                    SnapshotMode::Latest
                };
                return Ok(Request::Snapshot(scene, mode));
            }
            if data["action"] == "mine" {
                let field = |key: &str, max: usize| -> Result<String, String> {
                    data[key]
                        .as_str()
                        .filter(|s| {
                            s.encode_utf16().count() <= max && !s.chars().any(char::is_control)
                        })
                        .map(str::to_owned)
                        .ok_or_else(|| format!("Invalid mining field: {key}"))
                };
                let line_id = field("lineId", 128)?;
                let term = field("term", 200)?;
                let text = lookup_text(data)?;
                let reader = field("reader", 20)?;
                let index = data["index"]
                    .as_u64()
                    .filter(|n| *n < 30)
                    .ok_or("Invalid dictionary entry")? as usize;
                if line_id.is_empty()
                    || term.is_empty()
                    || !matches!(reader.as_str(), "hachidori" | "yomitan" | "owotan")
                {
                    return Err("Choose a word from the text feed".into());
                }
                return Ok(Request::Mine {
                    scene,
                    line_id,
                    term,
                    text,
                    reading: field("reading", 200)?,
                    offset: data["offset"]
                        .as_u64()
                        .and_then(|n| usize::try_from(n).ok())
                        .ok_or("Invalid word offset")?,
                    reader,
                    index,
                });
            }
            Ok(if data["action"] == "stream" {
                let format = match data["format"].as_str() {
                    None | Some("mov") => Format::FragmentedMp4,
                    Some("flv") => Format::Flv,
                    _ => return Err("Unsupported remote media format".into()),
                };
                Request::Stream {
                    scene,
                    format,
                    portrait: data["portrait"] == true,
                }
            } else {
                Request::Feed(scene)
            })
        }
        Some("lookup") => Ok(Request::Lookup(lookup_text(data)?)),
        Some("dictionary") => Ok(Request::Dictionary(lookup_text(data)?)),
        _ => Err("Unknown remote client request".into()),
    }
}

fn lookup_text(data: &Value) -> Result<String, String> {
    let text = data["text"].as_str().unwrap_or("").trim();
    if text.is_empty() || text.encode_utf16().count() > 200 {
        return Err("Select up to 200 characters".into());
    }
    Ok(text.into())
}

pub async fn reply(
    socket: &mut (impl AsyncWrite + Unpin),
    result: Result<Value, String>,
) -> Result<(), String> {
    let response = match result {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(message) => json!({"ok":false,"error":message}),
    };
    let mut bytes = serde_json::to_vec(&response).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    timeout(Duration::from_secs(5), socket.write_all(&bytes))
        .await
        .map_err(|_| "Client stopped reading")?
        .map_err(|e| e.to_string())
}

pub async fn relay(
    source: &mut (impl AsyncRead + Unpin),
    listener: TcpListener,
) -> Result<(), String> {
    let (decoder, _) = timeout(Duration::from_secs(15), listener.accept())
        .await
        .map_err(|_| "The recorder did not open the remote media source")?
        .map_err(|e| e.to_string())?;
    relay_to(source, decoder).await
}

pub async fn relay_to(
    source: &mut (impl AsyncRead + Unpin),
    decoder: tokio::net::TcpStream,
) -> Result<(), String> {
    decoder.set_nodelay(true).map_err(|e| e.to_string())?;
    let (mut closed, mut sink) = decoder.into_split();
    let mut buf = vec![0; 64 * 1024];
    let mut probe = [0];
    loop {
        let size = tokio::select! {
            read = timeout(Duration::from_secs(15), source.read(&mut buf)) =>
                read.map_err(|_| "Remote client stopped sending media")?.map_err(|e| e.to_string())?,
            _ = closed.read(&mut probe) => return Err("The recorder closed the media source".into()),
        };
        if size == 0 {
            return Ok(());
        }
        timeout(Duration::from_secs(10), sink.write_all(&buf[..size]))
            .await
            .map_err(|_| "The recorder stopped reading media")?
            .map_err(|e| e.to_string())?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::BufReader, net::TcpStream};

    #[test]
    fn deck_stream_and_feed_share_a_scene_separate_from_android() {
        let mut data = json!({"client":"steam-deck", "game":"ことば", "action":"feed"});
        assert!(matches!(parse_action(&data), Ok(Request::Feed(s)) if s == "Steam Deck - ことば"));
        data["action"] = json!("stream");
        data["format"] = json!("flv");
        assert!(matches!(parse_action(&data), Ok(Request::Stream { scene, format: Format::Flv, .. }) if scene == "Steam Deck - ことば"));
    }

    #[tokio::test]
    async fn fresh_signature_is_required_for_each_request() {
        use p256::{
            ecdsa::{signature::Signer, SigningKey},
            elliptic_curve::rand_core::OsRng,
            pkcs8::EncodePublicKey,
        };
        let key = SigningKey::random(&mut OsRng);
        let public = key.verifying_key().to_public_key_der().unwrap();
        let header = json!({"v":2,"action":"stream","game":" ゲーム ","publicKey":STANDARD.encode(public.as_bytes())}).to_string();
        let mut replay = String::new();
        for first in [true, false] {
            let (client, server) = tokio::io::duplex(8192);
            let server = tokio::spawn(async move {
                let mut socket = BufReader::new(server);
                let request = request(&mut socket).await?;
                let byte = socket.read_u8().await.unwrap();
                Ok::<_, String>((request, byte))
            });
            let mut client = BufReader::new(client);
            client
                .get_mut()
                .write_all(format!("{header}\n").as_bytes())
                .await
                .unwrap();
            let challenge: Value =
                serde_json::from_slice(&line(&mut client, 4096).await.unwrap()).unwrap();
            if first {
                let message = format!(
                    "GSM Remote v2\n{}\n{header}",
                    challenge["data"]["challenge"].as_str().unwrap()
                );
                let signature: Signature = key.sign(message.as_bytes());
                replay = STANDARD.encode(signature.to_der().as_bytes());
            }
            client
                .get_mut()
                .write_all(format!("{replay}\nX").as_bytes())
                .await
                .unwrap();
            let result = server.await.unwrap();
            if first {
                let ((_, action), byte) = result.unwrap();
                assert!(matches!(action, Request::Stream{scene:s,..} if s == "Android - ゲーム"));
                assert_eq!(byte, b'X');
            } else {
                assert!(result.is_err());
            }
        }
    }

    #[test]
    fn validates_device_and_game_names() {
        assert!(parse_action(&json!({"action":"pair","device":"Pixel 8 Pro"})).is_ok());
        assert!(parse_action(&json!({"action":"pair","device":"Pixel\nAllow?"})).is_err());
        assert!(parse_action(&json!({"action":"stream","game":"../game"})).is_err());
    }

    #[tokio::test]
    async fn relays_binary_media() {
        let media = [0, 0, 0, 20, 102, 116, 121, 112, 0, 255];
        let mut input = &media[..];
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut decoder = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        relay(&mut input, listener).await.unwrap();
        let mut actual = Vec::new();
        decoder.read_to_end(&mut actual).await.unwrap();
        assert_eq!(actual, media);
    }
}
