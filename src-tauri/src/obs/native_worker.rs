//! One private pipe per capture worker. Replies can arrive out of order
//! because replay exports continue while capture and source selection proceed.
use image::DynamicImage;
use serde_json::{json, Value};
use std::{collections::HashMap, io, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
};

pub(super) enum Output {
    Json(Value),
    Frame(DynamicImage),
}

type Reply = oneshot::Sender<Result<Output, String>>;
type Response = oneshot::Receiver<Result<Output, String>>;
type Request = (&'static str, Value, Reply);

async fn read_frame(
    reader: &mut (impl AsyncRead + Unpin),
    header: &mut Value,
) -> io::Result<DynamicImage> {
    let gray = header.get("gray8").is_some();
    let dimensions = header[if gray { "gray8" } else { "rgba" }].take();
    let [width, height]: [u32; 2] = serde_json::from_value(dimensions)?;
    // Match the capture backends' pixel limit before allocating the payload.
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 64_000_000 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid native frame size",
        ));
    }
    if gray {
        let mut frame = image::GrayImage::new(width, height);
        reader.read_exact(frame.as_mut()).await?;
        Ok(frame.into())
    } else {
        let mut frame = image::RgbaImage::new(width, height);
        reader.read_exact(frame.as_mut()).await?;
        Ok(frame.into())
    }
}

#[derive(Clone)]
pub(super) struct Worker(mpsc::Sender<Request>);

impl Worker {
    pub fn closed(&self) -> bool {
        self.0.is_closed()
    }

    pub fn start(binary: &Path) -> Result<Self, String> {
        let mut cmd = Command::new(binary);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Cannot start native capture at {}: {e}", binary.display()))?;
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        let (tx, mut requests) = mpsc::channel::<Request>(16);
        tokio::spawn(async move {
            let mut pending: HashMap<u64, Reply> = HashMap::new();
            let mut id = 0u64;
            let mut picker = None;
            loop {
                tokio::select! {
                    request = requests.recv() => {
                        let Some((method, params, reply)) = request else {
                            // A discarded picker blocks on the desktop, so it can't
                            // read EOF. Drop the child now to dismiss the old dialog.
                            if picker.is_some() { return; }
                            break;
                        };
                        pending.retain(|_, reply| !reply.is_closed());
                        if pending.len() >= 32 {
                            let _ = reply.send(Err("Native capture is busy".into()));
                            continue;
                        }
                        id += 1;
                        if method == "permission" { picker = Some(id); }
                        let line = format!("{}\n", json!({"id":id,"method":method,"params":params}));
                        if input.write_all(line.as_bytes()).await.is_err() { break; }
                        pending.insert(id, reply);
                    }
                    line = output.next_line() => {
                        let Ok(Some(line)) = line else { break };
                        let Ok(mut message) = serde_json::from_str::<Value>(&line) else { break };
                        let Some(id) = message["id"].as_u64() else { break };
                        if picker == Some(id) { picker = None; }
                        // Consume the entire binary payload even if its caller timed out.
                        let result = if message.get("rgba").is_some() || message.get("gray8").is_some() {
                            let Ok(frame) = read_frame(output.get_mut(), &mut message).await else { break };
                            Ok(Output::Frame(frame))
                        } else if let Some(error) = message["error"]["message"].as_str() {
                            Err(error.to_owned())
                        } else { Ok(Output::Json(message["result"].take())) };
                        if let Some(reply) = pending.remove(&id) {
                            let _ = reply.send(result);
                        }
                    }
                }
            }
            drop(requests);
            drop(pending);
            drop(input); // EOF stops the recorder and its encoders.
            let _ = tokio::time::timeout(Duration::from_secs(15), child.wait()).await;
        });
        Ok(Self(tx))
    }

    pub fn request(&self, method: &'static str, params: Value) -> Result<Response, String> {
        let (reply, rx) = oneshot::channel();
        self.0
            .try_send((method, params, reply))
            .map_err(|e| format!("Native capture unavailable: {e}"))?;
        Ok(rx)
    }

    pub async fn call(&self, method: &'static str, params: Value) -> Result<Value, String> {
        Self::receive(method, self.request(method, params)?).await
    }

    pub async fn receive(method: &'static str, rx: Response) -> Result<Value, String> {
        match Self::receive_output(method, rx).await? {
            Output::Json(value) => Ok(value),
            Output::Frame(_) => Err(format!("Unexpected frame during {method}")),
        }
    }

    pub async fn receive_frame(rx: Response) -> Result<DynamicImage, String> {
        match Self::receive_output("ocr_frame", rx).await? {
            Output::Frame(image) => Ok(image),
            Output::Json(_) => Err("Missing native OCR frame".into()),
        }
    }

    async fn receive_output(method: &'static str, rx: Response) -> Result<Output, String> {
        let seconds = match method {
            "finish_longplay" => 610,
            "save" => 195,
            "permission" => 155,
            _ => 30,
        };
        tokio::time::timeout(Duration::from_secs(seconds), rx)
            .await
            .map_err(|_| format!("Native capture timed out during {method}"))?
            .map_err(|_| "Native capture worker exited".to_owned())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::GenericImageView;

    #[tokio::test]
    async fn binary_frame_preserves_pixels_and_the_following_reply() {
        // Newlines and bytes that are invalid UTF-8 can occur in any RGBA channel.
        let data = b"{\"rgba\":[2,1]}\n\x0a\xff\x00\x80\x0d\x0a\xfe\xff{\"id\":2}\n";
        for capacity in [1, data.len()] {
            let mut replies = BufReader::with_capacity(capacity, &data[..]).lines();
            let mut header: Value =
                serde_json::from_str(&replies.next_line().await.unwrap().unwrap()).unwrap();
            let frame = read_frame(replies.get_mut(), &mut header).await.unwrap();
            assert_eq!(frame.dimensions(), (2, 1));
            assert_eq!(frame.as_bytes(), &[10, 255, 0, 128, 13, 10, 254, 255]);
            assert_eq!(
                replies.next_line().await.unwrap().as_deref(),
                Some("{\"id\":2}")
            );
        }
    }

    #[tokio::test]
    async fn gray_frame_consumes_one_byte_per_pixel() {
        let mut stream = &b"\x0a\xff{\"id\":2}\n"[..];
        let frame = read_frame(&mut stream, &mut json!({"gray8":[2,1]}))
            .await
            .unwrap();
        assert_eq!(frame.as_luma8().unwrap().as_raw(), &[10, 255]);
        assert_eq!(stream, b"{\"id\":2}\n");
        assert!(read_frame(&mut &[0u8][..], &mut json!({"gray8":[2,1]}))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn rejects_truncated_or_invalid_native_frames() {
        for dimensions in [json!([2, 1]), json!([0, 1]), json!([u32::MAX, u32::MAX])] {
            assert!(
                read_frame(&mut &[0u8; 4][..], &mut json!({"rgba":dimensions}))
                    .await
                    .is_err()
            );
        }
    }

    /// Compare the real helper and Tokio receiver on a static, colored fixture.
    /// The caller owns the fixture and supplies an isolated temporary directory.
    #[tokio::test]
    #[ignore = "Requires GSM_OCR_PIPE_BENCH with a native helper and a stable test window"]
    async fn native_ocr_pipe_benchmark() {
        use gsm_overlay::ocr::GrayMode;
        let config: Value =
            serde_json::from_str(&std::env::var("GSM_OCR_PIPE_BENCH").unwrap()).unwrap();
        let worker = Worker::start(Path::new(config["binary"].as_str().unwrap())).unwrap();
        let options = &config["options"];
        let reading = |gray: Option<GrayMode>| {
            let params = json!({"source_id":options["source_id"],"gray":gray,"continuous":true});
            Worker::receive_frame(worker.request("ocr_frame", params).unwrap())
        };
        for recording in [false, true] {
            if recording {
                let status = worker.call("start", options.clone()).await.unwrap();
                assert_eq!(status["running"], true);
                println!("Video transport {}", status["video_transport"]);
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            let color = reading(None).await.unwrap();
            let modes = [None, Some(GrayMode::Bt601), Some(GrayMode::Grayscale)];
            let references = modes.map(|mode| match mode {
                Some(mode) => mode.convert(color.as_bytes()),
                None => color.as_bytes().to_vec(),
            });
            let mut times = [vec![], vec![], vec![]];
            for n in 0..=20 {
                for i in if n % 2 == 0 { [0, 1, 2] } else { [2, 1, 0] } {
                    tokio::time::sleep(Duration::from_millis(37)).await;
                    let start = std::time::Instant::now();
                    let frame = reading(modes[i]).await.unwrap();
                    let ms = start.elapsed().as_secs_f64() * 1000.;
                    assert_eq!(frame.dimensions(), color.dimensions());
                    assert!(
                        frame.as_bytes() == references[i],
                        "pixel mismatch for {:?}",
                        modes[i]
                    );
                    if n != 0 {
                        times[i].push(ms);
                    }
                }
            }
            for (i, mut samples) in times.into_iter().enumerate() {
                samples.sort_by(f64::total_cmp);
                println!(
                    "OCR_PIPE {}",
                    json!({
                        "recording":recording, "gray":modes[i], "dimensions":color.dimensions(),
                        "bytes":references[i].len(), "median_ms":(samples[9]+samples[10])/2.,
                        "p95_ms":samples[18], "count":samples.len()
                    })
                );
            }
            worker.call("stop", Value::Null).await.unwrap();
        }
    }
}
