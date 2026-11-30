//! One private pipe per capture worker. Replies can arrive out of order
//! because replay exports continue while capture and source selection proceed.
use image::RgbaImage;
use serde_json::{json, Value};
use std::{collections::HashMap, io, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
};

pub(super) enum Output {
    Json(Value),
    Frame(RgbaImage),
}

type Reply = oneshot::Sender<Result<Output, String>>;
type Response = oneshot::Receiver<Result<Output, String>>;
type Request = (&'static str, Value, Reply);

async fn read_frame(
    reader: &mut (impl AsyncRead + Unpin),
    dimensions: Value,
) -> io::Result<RgbaImage> {
    let [width, height]: [u32; 2] = serde_json::from_value(dimensions)?;
    // Match the capture backends' pixel limit before allocating the payload.
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 64_000_000 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid native frame size",
        ));
    }
    let mut frame = RgbaImage::new(width, height);
    reader.read_exact(frame.as_mut()).await?;
    Ok(frame)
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
            loop {
                tokio::select! {
                    request = requests.recv() => {
                        let Some((method, params, reply)) = request else { break };
                        pending.retain(|_, reply| !reply.is_closed());
                        if pending.len() >= 32 {
                            let _ = reply.send(Err("Native capture is busy".into()));
                            continue;
                        }
                        id += 1;
                        let line = format!("{}\n", json!({"id":id,"method":method,"params":params}));
                        if input.write_all(line.as_bytes()).await.is_err() { break; }
                        pending.insert(id, reply);
                    }
                    line = output.next_line() => {
                        let Ok(Some(line)) = line else { break };
                        let Ok(mut message) = serde_json::from_str::<Value>(&line) else { break };
                        let Some(id) = message["id"].as_u64() else { break };
                        // Consume the entire binary payload even if its caller timed out.
                        let result = if let Some(dimensions) = message.get_mut("rgba") {
                            let Ok(frame) = read_frame(output.get_mut(), dimensions.take()).await else { break };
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

    pub async fn receive_frame(rx: Response) -> Result<RgbaImage, String> {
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

    #[tokio::test]
    async fn binary_frame_preserves_pixels_and_the_following_reply() {
        // Newlines and bytes that are invalid UTF-8 can occur in any RGBA channel.
        let data = b"{\"rgba\":[2,1]}\n\x0a\xff\x00\x80\x0d\x0a\xfe\xff{\"id\":2}\n";
        for capacity in [1, data.len()] {
            let mut replies = BufReader::with_capacity(capacity, &data[..]).lines();
            let header: Value =
                serde_json::from_str(&replies.next_line().await.unwrap().unwrap()).unwrap();
            let frame = read_frame(replies.get_mut(), header["rgba"].clone())
                .await
                .unwrap();
            assert_eq!(frame.dimensions(), (2, 1));
            assert_eq!(frame.as_raw(), &[10, 255, 0, 128, 13, 10, 254, 255]);
            assert_eq!(
                replies.next_line().await.unwrap().as_deref(),
                Some("{\"id\":2}")
            );
        }
    }

    #[tokio::test]
    async fn rejects_truncated_or_invalid_native_frames() {
        for dimensions in [json!([2, 1]), json!([0, 1]), json!([u32::MAX, u32::MAX])] {
            assert!(read_frame(&mut &[0u8; 4][..], dimensions).await.is_err());
        }
    }
}
