use super::*;
use gsm_mining::encounters::WATCH_TAG;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

// A collection with one learning note, one manually watched note, and a note
// still in session review. No real Anki collection or media files are touched.
#[tokio::test]
async fn cached_matches_update_existing_groups_and_respect_review_and_caps() {
    let mut config = ProfileConfig::default();
    config.anki.encounters.young = true;
    config.anki.encounters.screenshots = 1;
    config.anki.encounters.audio = 1;
    let note = |id, word, tags: &[&str]| {
        json!({"noteId":id,"modelName":"Kiku","tags":tags,"fields":{
            "Expression":word, "Sentence":"<b>Original</b>", "Picture":"<img src='old.png'>","SentenceAudio":""
        }})
    };
    let manual = note(100, "猫", &[WATCH_TAG]);
    let responses = [
        ("findNotes", json!([100, 101, 102])),
        ("findNotes", json!([101])),
        ("notesInfo", json!([manual, note(101, "食べる", &[])])),
        ("findNotes", json!([])),
    ];
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let host = tokio::spawn(async move {
        for (i, (action, result)) in responses.into_iter().enumerate() {
            let (socket, _) = listener.accept().await.unwrap();
            let mut input = BufReader::new(socket);
            let mut len = None;
            loop {
                let mut header = String::new();
                assert_ne!(input.read_line(&mut header).await.unwrap(), 0);
                if header == "\r\n" {
                    break;
                }
                if let Some(n) = header.to_lowercase().strip_prefix("content-length:") {
                    len = Some(n.trim().parse().unwrap());
                }
            }
            let mut body = vec![0; len.unwrap()];
            input.read_exact(&mut body).await.unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["action"], action);
            match i {
                0 => assert!(body["params"]["query"]
                    .as_str()
                    .unwrap()
                    .contains("is:new OR is:learn")),
                1 => assert_eq!(body["params"]["query"], "(is:new OR is:learn) nid:100,101"),
                2 => assert_eq!(body["params"]["notes"], json!([100, 101])),
                3 => assert!(body["params"]["query"]
                    .as_str()
                    .unwrap()
                    .ends_with(" nid:100")),
                _ => unreachable!(),
            }
            let reply = json!({"error":null,"result":result}).to_string();
            input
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
        }
    });
    let client = crate::test_http_client();
    let anki = Collection {
        client: &client,
        url: &url,
        api_key: None,
    };
    let mut index = Index::default();
    index
        .refresh(&anki, &config.anki, None, &HashSet::from([102]))
        .await
        .unwrap();
    let matches =
        |index: &Index, word: &str| index.matches(HashSet::from([word.into()]), "a different line");
    assert_eq!(matches(&index, "食べる").len(), 1);
    let target = matches(&index, "猫").pop().unwrap();
    assert!(!target.accepts("original"));
    assert_eq!(choose_media(target.budget, false, true), (false, false));
    assert_eq!(choose_media(target.budget, true, true), (true, true));

    let mut saved = AnkiCard::from_anki_connect(&manual).unwrap();
    let patch = context_patch(
        &config,
        &saved,
        "A different line",
        "",
        "Game",
        Some(&"voice.opus".into()),
        Some(&"second.png".into()),
    )
    .unwrap();
    assert_eq!(patch["id"], 100);
    assert!(patch["fields"].get("Expression").is_none());
    for (name, value) in patch["fields"].as_object().unwrap() {
        saved.set_field_value(name, value.as_str().unwrap().into());
    }
    let sentence = saved.get_field("Sentence").unwrap();
    let group = sentence.split_once('>').unwrap().0;
    let group_id = group.strip_prefix("<span ").unwrap();
    assert!(saved.get_field("SentenceAudio").unwrap().contains(group_id));
    let images = saved.get_field("Picture").unwrap();
    assert!(images.contains(&format!("<img {group_id} src=\"second.png\">")));
    assert!(images.contains("old.png"));
    assert!(Target::from_note(&saved, &config.anki, false).is_none());
    config.anki.encounters.audio = 2;
    assert!(!Target::from_note(&saved, &config.anki, false)
        .unwrap()
        .accepts("a different line"));
    index
        .refresh(&anki, &config.anki, Some(&[100]), &HashSet::new())
        .await
        .unwrap();
    assert!(matches(&index, "猫").is_empty());
    assert_eq!(matches(&index, "食べる").len(), 1);
    host.await.unwrap();
}
