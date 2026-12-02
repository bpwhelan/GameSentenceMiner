package org.gamesentenceminer.remote;

import android.media.MediaFormat;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;

/** FLV sends one AVC access unit or AAC packet per tag. No fragment or GOP needs to fill. */
final class LiveFlv {
    private final DataOutputStream out;
    private byte[] scratch = new byte[0];

    LiveFlv(OutputStream sink) throws IOException {
        out = new DataOutputStream(new BufferedOutputStream(sink, 32768));
        out.write(new byte[]{'F','L','V',1,5,0,0,0,9,0,0,0,0});
    }

    private static byte[] config(MediaFormat format, String name) throws IOException {
        ByteBuffer source = format.getByteBuffer(name);
        if (source == null) throw new IOException("Encoder did not supply " + name);
        ByteBuffer data = source.duplicate();
        byte[] value = new byte[data.remaining()];
        data.get(value);
        return value;
    }

    int configure(boolean video, MediaFormat format) throws IOException {
        byte[] data = config(format, "csd-0");
        if (video) {
            if (data.length == 0) throw new IOException("Missing H.264 configuration");
            if (data[0] != 1) {
                byte[] pps = config(format, "csd-1");
                int s = prefix(data, 0, data.length), p = prefix(pps, 0, pps.length);
                if (data.length - s < 4 || pps.length <= p) throw new IOException("Invalid H.264 configuration");
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                DataOutputStream avc = new DataOutputStream(bytes);
                avc.writeByte(1); avc.write(data, s + 1, 3); avc.writeByte(255); avc.writeByte(225);
                avc.writeShort(data.length - s); avc.write(data, s, data.length - s);
                avc.writeByte(1); avc.writeShort(pps.length - p); avc.write(pps, p, pps.length - p);
                data = bytes.toByteArray();
            }
        }
        tag(video, true, 0, 0, data, data.length);
        return video ? 1 : 0;
    }

    private static int prefix(byte[] b, int at, int end) {
        if (at + 3 <= end && b[at] == 0 && b[at+1] == 0) {
            if (b[at+2] == 1) return 3;
            if (at + 4 <= end && b[at+2] == 0 && b[at+3] == 1) return 4;
        }
        return 0;
    }

    void sample(boolean video, boolean key, long us, ByteBuffer data) throws IOException {
        int n = data.remaining();
        if (scratch.length < n) scratch = new byte[n];
        data.get(scratch, 0, n);
        if (video && prefix(scratch, 0, n) != 0) {
            // MediaCodec AVC is normally Annex B. FLV carries length-prefixed NAL units.
            ByteArrayOutputStream bytes = new ByteArrayOutputStream(n + 16);
            DataOutputStream nals = new DataOutputStream(bytes);
            int at = 0;
            while (at < n) {
                int start = at + prefix(scratch, at, n);
                at = start;
                while (at < n && prefix(scratch, at, n) == 0) at++;
                nals.writeInt(at - start);
                nals.write(scratch, start, at - start);
            }
            byte[] packet = bytes.toByteArray();
            tag(true, key, 1, us / 1000, packet, packet.length);
        } else {
            tag(video, key, 1, us / 1000, scratch, n);
        }
    }

    private void u24(int value) throws IOException {
        out.writeByte(value >>> 16); out.writeShort(value);
    }

    private void tag(boolean video, boolean key, int packet, long ms, byte[] data, int size) throws IOException {
        int length = size + (video ? 5 : 2);
        out.writeByte(video ? 9 : 8); u24(length);
        u24((int) ms); out.writeByte((int)(ms >>> 24)); u24(0);
        out.writeByte(video ? (key ? 0x17 : 0x27) : 0xaf);
        out.writeByte(packet);
        if (video) u24(0); // No B frames, so DTS equals PTS.
        out.write(data, 0, size);
        out.writeInt(11 + length);
        out.flush();
    }
}
