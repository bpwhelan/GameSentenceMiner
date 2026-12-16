use super::*;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

#[tokio::test]
async fn dictionary_note_recovers_after_anki_commits_without_reply() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let host = tokio::spawn(async move {
        let mut added = false;
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(socket);
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert!(stream.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    length = n.trim().parse().unwrap();
                }
            }
            let mut bytes = vec![0; length];
            stream.read_exact(&mut bytes).await.unwrap();
            let data: Value = serde_json::from_slice(&bytes).unwrap();
            let action = data["action"].as_str().unwrap();
            let result = match action {
                "findNotes" => {
                    assert_eq!(data["params"]["query"], "tag:gsm_mobile_fixture");
                    if added {
                        json!([42])
                    } else {
                        json!([])
                    }
                }
                "modelFieldNames" => json!(["Sentence", "Word"]),
                "addNote" => {
                    assert!(!added);
                    let n = &data["params"]["note"];
                    assert_eq!(n["fields"]["Sentence"], "A &amp; B");
                    assert_eq!(n["fields"]["Word"], "B");
                    assert!(n["tags"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("gsm_mobile_fixture")));
                    added = true;
                    continue;
                }
                other => panic!("unexpected {other}"),
            };
            let reply = json!({"error":null,"result":result}).to_string();
            stream
                .get_mut()
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}",
                        reply.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            if added {
                break;
            }
        }
    });
    let client = crate::test_http_client();
    let collection = Collection {
        client: &client,
        url: &url,
        api_key: None,
    };
    let mut cfg = ProfileConfig::default();
    cfg.anki.sentence.name = "Sentence".into();
    let tag = "gsm_mobile_fixture";
    let first = dictionary_note(&collection,&cfg,tag,"Game","A & B",|| async {
        Ok(json!({"note":{"deckName":"Test","modelName":"Model","fields":{"Word":"B"},"tags":[],"options":{}}}))
    }).await;
    assert!(first.is_err());
    let second = dictionary_note(&collection, &cfg, tag, "Game", "A & B", || async {
        panic!("duplicate draft")
    })
    .await;
    assert_eq!(second.unwrap(), 42);
    host.await.unwrap();
}

#[test]
#[ignore = "requires FFmpeg"]
fn replay_preserves_stereo_and_legacy_pcm_and_the_original_clock() {
    let scratch = tempfile::tempdir().unwrap();
    let tools = MediaTools::discover(None, scratch.path().into());
    let frame = image::RgbImage::from_pixel(95, 63, image::Rgb([30, 170, 40]));
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode_image(&frame)
        .unwrap();
    for (rate, channels) in [(48000, 2), (16000, 1)] {
        let mut pcm = Vec::new();
        for i in 0..rate {
            pcm.extend_from_slice(
                &((i as f32 * 0.7).sin().mul_add(2000., 0.) as i16).to_le_bytes(),
            );
            if channels == 2 {
                pcm.extend_from_slice(&(i as i16).wrapping_neg().to_le_bytes());
            }
        }
        for image in [&jpeg[..], &[]] {
            let (path, end) = replay(&tools, image, &pcm, 1700000000., channels == 2).unwrap();
            let path = path.unwrap();
            assert_eq!(end, 1700000001.);
            assert_eq!(gsm_mining::ffmpeg::file_mtime_epoch(&path), Some(end));
            let args = [
                "-v",
                "error",
                "-i",
                path.to_str().unwrap(),
                "-map",
                "0:a:0",
                "-f",
                "s16le",
                "pipe:1",
            ]
            .map(str::to_owned);
            let decoded = std::process::Command::new(&tools.ffmpeg)
                .args(&args)
                .output()
                .unwrap();
            assert!(decoded.status.success());
            assert_eq!(decoded.stdout.len(), pcm.len());
            assert!(decoded.stdout == pcm);
            std::fs::remove_file(path).unwrap();
        }
    }
}
