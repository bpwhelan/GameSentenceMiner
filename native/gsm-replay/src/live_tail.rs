//! Snapshot the complete pictures in an open MPEG-TS segment. The recorder
//! writes one video PES per picture, in display order (no B-frames).
use crate::replay::{error, write_padded_ts, Segment};
use kimochi_capture::Result;
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

#[derive(Default)]
pub(crate) struct LiveTail {
    source: Option<(String, File)>,
    bytes: Vec<u8>,
    scanned: usize,
    saw_picture: bool,
}

impl LiveTail {
    pub fn snapshot(
        &mut self,
        spool: &Path,
        snapshot: &Path,
        closed: &[Segment],
        end: f64,
    ) -> Result<Option<Segment>> {
        let start = closed.last().map_or(0., |s| s.end);
        if end <= start + 0.000001 {
            return Ok(None);
        }
        let index = match closed.last() {
            Some(s) => {
                s.name
                    .trim_start_matches("segment-")
                    .trim_end_matches(".ts")
                    .parse::<u64>()
                    .map_err(|e| error("segment_index", e))?
                    + 1
            }
            None => 0,
        };
        let name = format!("segment-{index:06}.ts");
        if self
            .source
            .as_ref()
            .is_none_or(|(current, _)| *current != name)
        {
            let file = match File::open(spool.join(&name)) {
                Ok(file) => file,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    return Ok(None)
                }
                Err(e) => return Err(error("replay_copy", e)),
            };
            self.source = Some((name.clone(), file));
            self.bytes.clear();
            self.scanned = 0;
            self.saw_picture = false;
        }
        let (_, file) = self.source.as_mut().unwrap();
        file.read_to_end(&mut self.bytes)
            .map_err(|e| error("replay_copy", e))?;
        let target = (end * 90_000.).round() as u64;
        for packet in self.bytes[self.scanned..].as_chunks::<188>().0 {
            // The next picture's header proves every byte of its predecessor
            // reached disk. Never hard-link the file FFmpeg is still extending.
            if let Some(pts) = video_pts(packet) {
                if !self.saw_picture {
                    let start_pts = (start * 90_000.).round() as u64;
                    // Use the closed index if the muxer chose a different time origin.
                    if pts.wrapping_sub(start_pts).wrapping_add(1) % (1 << 33) > 2 {
                        return Ok(None);
                    }
                }
                if self.saw_picture && pts.wrapping_sub(target) % (1 << 33) < (1 << 32) {
                    write_padded_ts(&snapshot.join(&name), &self.bytes[..self.scanned])
                        .map_err(|e| error("replay_copy", e))?;
                    return Ok(Some(Segment { name, start, end }));
                }
                self.saw_picture = true;
            }
            self.scanned += 188;
        }
        Ok(None)
    }
}

fn video_pts(packet: &[u8]) -> Option<u64> {
    if packet[0] != 0x47 || packet[1] & 0xc0 != 0x40 || packet[3] & 0x10 == 0 {
        return None;
    }
    let offset = if packet[3] & 0x20 == 0 {
        4
    } else {
        5 + usize::from(packet[4])
    };
    let pes = packet.get(offset..offset + 14)?;
    if pes[..3] != [0, 0, 1] || pes[3] & 0xf0 != 0xe0 || pes[7] & 0x80 == 0 || pes[8] < 5 {
        return None;
    }
    Some(
        (u64::from(pes[9] & 0x0e) << 29)
            | (u64::from(pes[10]) << 22)
            | (u64::from(pes[11] & 0xfe) << 14)
            | (u64::from(pes[12]) << 7)
            | u64::from(pes[13] >> 1),
    )
}
