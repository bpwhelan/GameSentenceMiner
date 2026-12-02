package org.gamesentenceminer.remote;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.*;
import android.media.projection.MediaProjection;
import android.view.Surface;
import androidx.media3.common.util.MediaFormatUtil;
import androidx.media3.muxer.BufferInfo;
import androidx.media3.muxer.FragmentedMp4Muxer;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.channels.Channels;
import java.util.function.BooleanSupplier;

/** One worker interleaves both codecs so a slow network cannot build an unbounded output queue. */
@androidx.annotation.OptIn(markerClass = androidx.media3.common.util.UnstableApi.class)
final class GameEncoder implements AutoCloseable {
    private static final int RATE = 48000;
    private static final int PCM_FRAME_BYTES = 4; // Stereo signed 16-bit samples.
    private MediaCodec video, audio;
    private AudioRecord playback;
    private VirtualDisplay display;
    private final ProjectionFrames frames = new ProjectionFrames();
    private Surface surface;
    private FragmentedMp4Muxer muxer;
    private LiveFlv live;
    private int videoTrack = -1, audioTrack = -1, audioInput = -1;
    private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
    private long audioFrames, audioStartUs, videoOffsetUs, clockStartUs;
    private boolean haveVideo;
    private long lastKeyUs, lastKeyRequestUs;

    void start(Context context, MediaProjection projection, OutputStream stream, boolean lowLatency) throws Exception {
        boolean portrait = HostConnection.settings(context).getBoolean("portrait", false);
        int width = portrait ? 720 : 1280, height = portrait ? 1280 : 720;
        MediaFormat vf = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height);
        vf.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        vf.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
        vf.setInteger(MediaFormat.KEY_BIT_RATE, 4_000_000);
        vf.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
        if (lowLatency) {
            vf.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
            vf.setInteger(MediaFormat.KEY_LATENCY, 0);
        }
        video = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        video.configure(vf, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        surface = video.createInputSurface();

        MediaFormat af = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, RATE, 2);
        af.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        af.setInteger(MediaFormat.KEY_BIT_RATE, 128000);
        audio = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        audio.configure(af, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);

        AudioPlaybackCaptureConfiguration capture = new AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_GAME).addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN).build();
        AudioFormat pcm = new AudioFormat.Builder().setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build();
        int minimum = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        if (context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            throw new IOException("Game audio permission was revoked");
        }
        playback = new AudioRecord.Builder().setAudioFormat(pcm).setBufferSizeInBytes(Math.max(minimum, RATE))
                .setAudioPlaybackCaptureConfig(capture).build();
        if (lowLatency) live = new LiveFlv(stream);
        else muxer = new FragmentedMp4Muxer.Builder(Channels.newChannel(stream)).setFragmentDurationMs(500).build();
        audio.start();
        video.start();
        clockStartUs = nowUs();
        lastKeyUs = clockStartUs;
        playback.startRecording();
        display = projection.createVirtualDisplay("GSM Remote", width, height,
                context.getResources().getDisplayMetrics().densityDpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                frames.start(surface, width, height), null, null);
        if (display == null) throw new IOException("Android could not start game capture");
    }

    void encode(BooleanSupplier stopped) throws Exception {
        while (!stopped.getAsBoolean()) {
            long now = nowUs();
            if (now - lastKeyUs >= 800_000 && now - lastKeyRequestUs >= 800_000) {
                android.os.Bundle sync = new android.os.Bundle();
                sync.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                video.setParameters(sync);
                lastKeyRequestUs = now;
            }
            frames.draw();
            feedAudio();
            drain(audio, false);
            drain(video, true);
            if (nowUs() - lastKeyUs > 10_000_000) throw new IOException("No video keyframes from Android");
        }
    }

    private static long nowUs() { return System.nanoTime() / 1000; }

    private void feedAudio() throws IOException {
        if (audioInput < 0) audioInput = audio.dequeueInputBuffer(0);
        if (audioInput < 0) return;
        ByteBuffer buffer = audio.getInputBuffer(audioInput);
        buffer.clear();
        int count = playback.read(buffer, Math.min(4096, buffer.remaining()), AudioRecord.READ_NON_BLOCKING);
        if (count < 0) throw new IOException("Android game audio capture failed (" + count + ")");
        if (count == 0) return;
        long frames = count / PCM_FRAME_BYTES;
        if (audioFrames == 0) audioStartUs = Math.max(0, nowUs() - clockStartUs - frames * 1_000_000 / RATE);
        audio.queueInputBuffer(audioInput, 0, count, audioStartUs + audioFrames * 1_000_000 / RATE, 0);
        audioInput = -1;
        audioFrames += frames;
    }

    private void drain(MediaCodec codec, boolean isVideo) throws Exception {
        int index = codec.dequeueOutputBuffer(info, isVideo ? 4000 : 0);
        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            int track = live == null ? muxer.addTrack(MediaFormatUtil.createFormatFromMediaFormat(codec.getOutputFormat()))
                    : live.configure(isVideo, codec.getOutputFormat());
            if (isVideo) videoTrack = track; else audioTrack = track;
            if (videoTrack >= 0 && audioTrack >= 0 && !haveVideo) {
                android.os.Bundle sync = new android.os.Bundle();
                sync.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                video.setParameters(sync);
            }
            return;
        }
        if (index < 0) return;
        try {
            if (videoTrack < 0 || audioTrack < 0 || info.size == 0
                    || (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) return;
            boolean key = isVideo && (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
            if (!haveVideo) {
                if (!key) return;
                haveVideo = true;
                videoOffsetUs = nowUs() - clockStartUs - info.presentationTimeUs;
            }
            if (key) lastKeyUs = nowUs();
            long pts = info.presentationTimeUs + (isVideo ? videoOffsetUs : 0);
            ByteBuffer sample = codec.getOutputBuffer(index);
            sample.position(info.offset).limit(info.offset + info.size);
            if (live != null) live.sample(isVideo, key, Math.max(0, pts), sample.slice());
            else muxer.writeSampleData(isVideo ? videoTrack : audioTrack, sample.slice(),
                    new BufferInfo(Math.max(0, pts), info.size, key ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0));
        } finally { codec.releaseOutputBuffer(index, false); }
    }

    @Override public void close() throws Exception {
        if (display != null) display.release();
        frames.close();
        if (playback != null) playback.release();
        if (video != null) video.release();
        if (audio != null) audio.release();
        if (surface != null) surface.release();
        if (muxer != null) muxer.close();
    }
}
