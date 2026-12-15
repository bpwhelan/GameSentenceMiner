//! Pin complete pictures from the open segment without waiting for a keyframe.
use crate::replay::{error, write_padded_ts, Segment};
use crate::session::video::VideoEncoder;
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
        end_tick: u64,
        fps: u32,
        encoder: VideoEncoder,
    ) -> Result<Option<Segment>> {
        let end = end_tick as f64 / f64::from(fps);
        let start = closed.last().map_or(0., |s| s.end);
        if end <= start + 0.000001 {
            return Ok(None);
        }
        let index = match closed.last() {
            Some(s) => {
                Path::new(&s.name)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.strip_prefix("segment-"))
                    .ok_or_else(|| error("segment_index", "Invalid segment name"))?
                    .parse::<u64>()
                    .map_err(|e| error("segment_index", e))?
                    + 1
            }
            None => 0,
        };
        let name = format!("segment-{index:06}.{}", encoder.extension());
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
        if encoder.is_av1() {
            if let Some(bytes) = self.ivf_prefix(start, (end_tick - 1) as f64 / f64::from(fps)) {
                std::fs::write(snapshot.join(&name), bytes).map_err(|e| error("replay_copy", e))?;
                return Ok(Some(Segment { name, start, end }));
            }
            return Ok(None);
        }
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

    // Each IVF picture carries a byte length and a capture tick. Include only
    // complete pictures and keep the picture held across a cut in sparse video.
    fn ivf_prefix(&mut self, start: f64, last_frame: f64) -> Option<&[u8]> {
        let header = self.bytes.get(..32)?;
        if &header[..4] != b"DKIF" || &header[8..12] != b"AV01" {
            return None;
        }
        let rate = u32::from_le_bytes(header[16..20].try_into().ok()?);
        let scale = u32::from_le_bytes(header[20..24].try_into().ok()?);
        if scale == 0 || rate == 0 {
            return None;
        }
        let ticks = f64::from(rate) / f64::from(scale);
        let start = (start * ticks).round() as u64;
        let last_pts = (last_frame * ticks).round() as u64;
        self.scanned = self.scanned.max(32);
        loop {
            let packet = self.bytes.get(self.scanned..self.scanned + 12)?;
            let len = u32::from_le_bytes(packet[..4].try_into().ok()?) as usize;
            let pts = u64::from_le_bytes(packet[4..12].try_into().ok()?);
            if self.scanned == 32 && pts != start {
                return None;
            }
            if pts > last_pts {
                return (self.scanned > 32).then_some(&self.bytes[..self.scanned]);
            }
            let next = (self.scanned + 12).checked_add(len)?;
            if next > self.bytes.len() {
                return None;
            }
            self.scanned = next;
            if pts == last_pts {
                return Some(&self.bytes[..next]);
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ivf_snapshot_waits_for_the_last_picture_and_excludes_future_packets() {
        let mut tail = LiveTail::default();
        tail.bytes.resize(32, 0);
        tail.bytes[..4].copy_from_slice(b"DKIF");
        tail.bytes[8..12].copy_from_slice(b"AV01");
        tail.bytes[16..20].copy_from_slice(&90_000u32.to_le_bytes());
        tail.bytes[20..24].copy_from_slice(&1u32.to_le_bytes());
        let packet =
            |pts: u64| [2u32.to_le_bytes().as_slice(), &pts.to_le_bytes(), &[7, 9]].concat();
        let first = packet(180_000);
        let next = packet(270_000);
        tail.bytes.extend_from_slice(&first);
        tail.bytes.extend_from_slice(&next[..13]);
        assert!(tail.ivf_prefix(2., 3.).is_none());
        tail.bytes.push(next[13]);
        assert_eq!(tail.ivf_prefix(2., 3.).unwrap().len(), 32 + 2 * 14);

        // A picture held through the cut needs no packet from the future.
        tail.scanned = 0;
        assert_eq!(tail.ivf_prefix(2., 2.5).unwrap().len(), 32 + 14);
    }
}
