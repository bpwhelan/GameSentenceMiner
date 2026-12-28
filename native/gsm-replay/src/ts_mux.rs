//! Minimal single-stream ISO/IEC 13818-1 MPEG-TS packetizer for H.264 Annex-B frames.
//! Used when direct GPU NVENC falls back to H.264 (e.g., GTX 10/16 and RTX 20/30).
#![cfg_attr(not(any(windows, test)), allow(dead_code))]

const TS_PACKET_SIZE: usize = 188;
const PAT_PID: u16 = 0x0000;
const PMT_PID: u16 = 0x1000;
const VIDEO_PID: u16 = 0x0100;
const H264_STREAM_TYPE: u8 = 0x1B;
const PTS_MASK: u64 = (1 << 33) - 1;

pub(crate) struct TsMuxer {
    pat_cc: u8,
    pmt_cc: u8,
    video_cc: u8,
}

impl Default for TsMuxer {
    fn default() -> Self {
        Self {
            pat_cc: 0,
            pmt_cc: 0,
            video_cc: 0,
        }
    }
}

impl TsMuxer {
    /// Packetize one H.264 Annex-B access unit with an explicit 90 kHz PTS into
    /// complete 188-byte MPEG-TS packets. Emits PAT + PMT and sets
    /// `random_access_indicator` on keyframes so any GOP is independently decodable.
    pub(crate) fn packetize(&mut self, pts_90k: u64, keyframe: bool, annex_b: &[u8]) -> Vec<u8> {
        let pts = pts_90k & PTS_MASK;
        const AUD: &[u8] = &[0, 0, 0, 1, 0x09, 0xF0];
        let aud = if starts_with_aud(annex_b) {
            &[][..]
        } else {
            AUD
        };
        let pes = build_pes_header(pts);
        let prefix = pes.len() + aud.len();
        let payload_len = prefix + annex_b.len();
        // Only the first packet of a keyframe needs the eight-byte PCR field.
        let packets = (payload_len + if keyframe { 8 } else { 0 }).div_ceil(184);
        let mut out = Vec::with_capacity((packets + if keyframe { 2 } else { 0 }) * TS_PACKET_SIZE);
        if keyframe {
            self.write_pat(&mut out);
            self.write_pmt(&mut out);
        }

        // The PES header and optional access unit delimiter always fit in the
        // first packet. Copy the coded picture directly into the TS output.
        let mut body = annex_b;
        for index in 0..packets {
            let first = index == 0;
            let pcr = first && keyframe;
            let header_len = if first { prefix } else { 0 };
            let take = (body.len() + header_len).min(if pcr { 176 } else { 184 });
            let stuffing = 184 - take;
            out.extend_from_slice(&[
                0x47,
                (if first { 0x40 } else { 0 }) | ((VIDEO_PID >> 8) as u8 & 0x1F),
                VIDEO_PID as u8,
                (if stuffing == 0 { 0x10 } else { 0x30 }) | self.video_cc,
            ]);
            self.video_cc = (self.video_cc + 1) & 0x0F;
            if stuffing != 0 {
                let start = out.len();
                out.resize(start + stuffing, 0xFF);
                out[start] = (stuffing - 1) as u8;
                if pcr {
                    out[start + 1] = 0x50; // random_access_indicator | PCR_flag
                    encode_pcr(&mut out[start + 2..start + 8], pts);
                } else if stuffing >= 2 {
                    out[start + 1] = 0;
                }
            }
            if first {
                out.extend_from_slice(&pes);
                out.extend_from_slice(aud);
            }
            let (data, rest) = body.split_at(take - header_len);
            out.extend_from_slice(data);
            body = rest;
        }
        debug_assert!(body.is_empty());
        out
    }

    fn write_pat(&mut self, out: &mut Vec<u8>) {
        let mut pkt = [0xFFu8; TS_PACKET_SIZE];
        pkt[0] = 0x47;
        pkt[1] = 0x40 | ((PAT_PID >> 8) as u8 & 0x1F);
        pkt[2] = (PAT_PID & 0xFF) as u8;
        pkt[3] = 0x10 | self.pat_cc;
        self.pat_cc = (self.pat_cc + 1) & 0x0F;
        pkt[4] = 0x00; // pointer_field
        let section = [
            0x00, // table_id = PAT
            0xB0, 0x0D, // section_syntax_indicator=1, section_length=13
            0x00, 0x01, // transport_stream_id=1
            0xC1, // version=0, current_next=1
            0x00, 0x00, // section_number=0, last_section_number=0
            0x00, 0x01, // program_number=1
            0xE0 | ((PMT_PID >> 8) as u8 & 0x1F),
            (PMT_PID & 0xFF) as u8,
        ];
        pkt[5..5 + section.len()].copy_from_slice(&section);
        let crc = mpeg2_crc32(&section);
        pkt[5 + section.len()..5 + section.len() + 4].copy_from_slice(&crc.to_be_bytes());
        out.extend_from_slice(&pkt);
    }

    fn write_pmt(&mut self, out: &mut Vec<u8>) {
        let mut pkt = [0xFFu8; TS_PACKET_SIZE];
        pkt[0] = 0x47;
        pkt[1] = 0x40 | ((PMT_PID >> 8) as u8 & 0x1F);
        pkt[2] = (PMT_PID & 0xFF) as u8;
        pkt[3] = 0x10 | self.pmt_cc;
        self.pmt_cc = (self.pmt_cc + 1) & 0x0F;
        pkt[4] = 0x00; // pointer_field
        let section = [
            0x02, // table_id = PMT
            0xB0, 0x12, // section_syntax_indicator=1, section_length=18
            0x00, 0x01, // program_number=1
            0xC1, // version=0, current_next=1
            0x00, 0x00, // section_number=0, last_section_number=0
            0xE0 | ((VIDEO_PID >> 8) as u8 & 0x1F),
            (VIDEO_PID & 0xFF) as u8, // PCR_PID
            0xF0, 0x00, // program_info_length=0
            H264_STREAM_TYPE,
            0xE0 | ((VIDEO_PID >> 8) as u8 & 0x1F),
            (VIDEO_PID & 0xFF) as u8, // elementary_PID
            0xF0, 0x00, // ES_info_length=0
        ];
        pkt[5..5 + section.len()].copy_from_slice(&section);
        let crc = mpeg2_crc32(&section);
        pkt[5 + section.len()..5 + section.len() + 4].copy_from_slice(&crc.to_be_bytes());
        out.extend_from_slice(&pkt);
    }
}

fn starts_with_aud(bytes: &[u8]) -> bool {
    (bytes.len() >= 5 && bytes[..4] == [0, 0, 0, 1] && (bytes[4] & 0x1F) == 9)
        || (bytes.len() >= 4 && bytes[..3] == [0, 0, 1] && (bytes[3] & 0x1F) == 9)
}

fn build_pes_header(pts: u64) -> [u8; 14] {
    [
        0x00,
        0x00,
        0x01,
        0xE0, // video stream 0
        0x00,
        0x00, // unbounded PES length for video
        0x80, // marker 10
        0x80, // PTS only
        0x05, // PTS header length
        0x21 | (((pts >> 30) as u8 & 0x07) << 1),
        (pts >> 22) as u8,
        0x01 | (((pts >> 15) as u8 & 0x7F) << 1),
        (pts >> 7) as u8,
        0x01 | (((pts as u8) & 0x7F) << 1),
    ]
}

fn encode_pcr(dst: &mut [u8], pts_90k: u64) {
    let base = pts_90k & PTS_MASK;
    dst[0] = (base >> 25) as u8;
    dst[1] = (base >> 17) as u8;
    dst[2] = (base >> 9) as u8;
    dst[3] = (base >> 1) as u8;
    dst[4] = (((base & 1) as u8) << 7) | 0x7E; // 6 reserved bits = 1, ext high bit = 0
    dst[5] = 0x00; // ext low 8 bits = 0
}

fn mpeg2_crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= u32::from(byte) << 24;
        for _ in 0..8 {
            if crc & 0x8000_0000 != 0 {
                crc = (crc << 1) ^ 0x04C1_1DB7;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

/// Extract video PTS (90 kHz) and `random_access_indicator` from a single 188-byte TS packet
/// when it begins a video PES access unit (PUSI set, video stream 0xE0..0xEF).
pub(crate) fn video_ts_start(packet: &[u8]) -> Option<(u64, bool)> {
    if packet.len() != TS_PACKET_SIZE
        || packet[0] != 0x47
        || packet[1] & 0xC0 != 0x40
        || packet[3] & 0x10 == 0
    {
        return None;
    }
    let (offset, rai) = if packet[3] & 0x20 == 0 {
        (4usize, false)
    } else {
        let af_len = usize::from(packet[4]);
        let rai = af_len >= 1 && (packet[5] & 0x40) != 0;
        (5 + af_len, rai)
    };
    let pes = packet.get(offset..offset + 14)?;
    if pes[..3] != [0, 0, 1] || pes[3] & 0xF0 != 0xE0 || pes[7] & 0x80 == 0 || pes[8] < 5 {
        return None;
    }
    let pts = (u64::from(pes[9] & 0x0E) << 29)
        | (u64::from(pes[10]) << 22)
        | (u64::from(pes[11] & 0xFE) << 14)
        | (u64::from(pes[12]) << 7)
        | u64::from(pes[13] >> 1);
    Some((pts, rai))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packetizes_keyframes_and_small_p_frames_with_exact_pts_and_188_alignment() {
        let mut mux = TsMuxer::default();
        let key = mux.packetize(180_000, true, &[0, 0, 0, 1, 0x67, 1, 2, 3]);
        assert_eq!(key.len() % 188, 0);
        // PAT + PMT + 1 video packet
        assert_eq!(key.len(), 3 * 188);
        assert!(key.chunks_exact(188).all(|p| p[0] == 0x47));
        assert_eq!(video_ts_start(&key[2 * 188..3 * 188]), Some((180_000, true)));

        // Test every short stuffing boundary (including 1-byte adaptation field edge case).
        for size in [1usize, 10, 163, 164, 165, 170, 500] {
            let mut payload = vec![0xAA; size];
            if size >= 5 {
                payload[..5].copy_from_slice(&[0, 0, 0, 1, 0x41]);
            }
            let ts = mux.packetize(183_000 + size as u64, false, &payload);
            assert_eq!(ts.len() % 188, 0);
            assert!(ts.chunks_exact(188).all(|p| p[0] == 0x47));
            assert_eq!(
                video_ts_start(&ts[..188]),
                Some((183_000 + size as u64, false))
            );
        }
    }

    #[test]
    fn packet_boundaries_preserve_payload_and_insert_only_missing_delimiters() {
        let mut mux = TsMuxer::default();
        for key in [false, true] {
            for delimiter in [&[][..], &[0, 0, 1, 9, 0xf0], &[0, 0, 0, 1, 9, 0xf0]] {
                for size in 0..560 {
                    let mut picture = delimiter.to_vec();
                    picture.extend((0..size).map(|i| (i * 31) as u8));
                    let ts = mux.packetize(12345, key, &picture);
                    assert_eq!(ts.len(), ts.capacity());
                    let mut payload = Vec::new();
                    let packets = ts.chunks_exact(188).skip(if key { 2 } else { 0 });
                    for (index, packet) in packets.enumerate() {
                        assert_eq!(packet[0], 0x47);
                        assert_eq!(packet[1] & 0x40 != 0, index == 0);
                        let start = if packet[3] & 0x20 != 0 {
                            5 + usize::from(packet[4])
                        } else {
                            4
                        };
                        payload.extend_from_slice(&packet[start..]);
                    }
                    let mut expected = build_pes_header(12345).to_vec();
                    if delimiter.is_empty() {
                        expected.extend_from_slice(&[0, 0, 0, 1, 9, 0xf0]);
                    }
                    expected.extend_from_slice(&picture);
                    assert_eq!(payload, expected);
                }
            }
        }
    }

    #[test]
    fn preserves_33_bit_pts_wrap_and_continuity_counters() {
        let mut mux = TsMuxer::default();
        let pts = (1u64 << 33) - 1;
        let ts = mux.packetize(pts, true, &vec![0x11; 1024]);
        assert_eq!(video_ts_start(&ts[2 * 188..3 * 188]), Some((pts, true)));
        let ccs: Vec<u8> = ts[2 * 188..]
            .chunks_exact(188)
            .map(|p| p[3] & 0x0F)
            .collect();
        for (i, &cc) in ccs.iter().enumerate() {
            assert_eq!(cc, (i as u8) & 0x0F);
        }
    }
}
