package org.gamesentenceminer.remote;

import android.content.Context;
import android.graphics.PixelFormat;
import android.hardware.display.*;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.os.Handler;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import java.nio.ByteBuffer;
import java.util.Arrays;

/** All methods run on the capture worker. Infer once a changed crop has settled. */
final class OfflineFrames implements AutoCloseable {
    private final Context context;
    private final Handler handler;
    private final MediaProjection projection;
    private final LocalOcr ocr;
    private int[] crop;
    private VirtualDisplay display;
    private ImageReader reader;
    private ByteBuffer pixels;
    private byte[] previous;
    private boolean dirty;
    private long changedAt;
    private int width, height, cropWidth, cropHeight;
    private final MediaProjection.Callback callback;

    OfflineFrames(Context context, Handler handler, MediaProjection projection, LocalOcr ocr, int[] crop,
        Runnable stop) {
        this.context = context;
        this.handler = handler;
        this.projection = projection;
        this.ocr = ocr;
        this.crop = crop;
        callback = new MediaProjection.Callback() {
            public void onStop() {
                stop.run();
            }
            public void onCapturedContentResize(int w, int h) {
                if (display != null)
                    resize(w, h);
            }
        };
        projection.registerCallback(callback, handler);
    }
    void start() {
        DisplayMetrics metrics = new DisplayMetrics();
        context.getSystemService(WindowManager.class).getDefaultDisplay().getRealMetrics(metrics);
        resize(metrics.widthPixels, metrics.heightPixels);
    }
    void setCrop(int[] value) {
        if (Arrays.equals(crop, value)) return;
        crop = value;
        previous = null;
        dirty = false;
        pixels = null;
    }
    private void resize(int w, int h) {
        if (w <= 0 || h <= 0)
            return;
        double scale = Math.min(1., 1280. / Math.max(w, h));
        int newWidth = Math.max(1, (int) (w * scale)), newHeight = Math.max(1, (int) (h * scale));
        if (width == newWidth && height == newHeight)
            return;
        width = newWidth;
        height = newHeight;
        int density = context.getResources().getDisplayMetrics().densityDpi;
        ImageReader next = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
        if (display == null)
            display = projection.createVirtualDisplay("GSM offline OCR", width, height, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, next.getSurface(), null, handler);
        else {
            display.resize(width, height, density);
            display.setSurface(next.getSurface());
        }
        if (reader != null)
            reader.close();
        reader = next;
        previous = null;
        dirty = false;
        pixels = null;
    }
    String sample() throws Exception {
        if (reader == null)
            return null;
        try (Image img = reader.acquireLatestImage()) {
            if (img != null) {
                int x = width * crop[0] / 100, y = height * crop[1] / 100;
                cropWidth = Math.min(width - x, Math.max(1, width * crop[2] / 100));
                cropHeight = Math.min(height - y, Math.max(1, height * crop[3] / 100));
                Image.Plane plane = img.getPlanes()[0];
                ByteBuffer src = plane.getBuffer();
                int stride = plane.getRowStride();
                if (plane.getPixelStride() != 4)
                    throw new IllegalStateException("Unsupported projection pixel layout.");
                byte[] grid = new byte[((cropWidth + 3) / 4) * ((cropHeight + 3) / 4)];
                int i = 0, changed = 0;
                for (int j = 0; j < cropHeight; j += 4)
                    for (int k = 0; k < cropWidth; k += 4) {
                        int at = (y + j) * stride + (x + k) * 4;
                        grid[i] = (byte) (((src.get(at) & 255) + 2 * (src.get(at + 1) & 255)
                                              + (src.get(at + 2) & 255))
                            / 4);
                        if (previous == null || Math.abs((grid[i] & 255) - (previous[i] & 255)) > 18)
                            changed++;
                        i++;
                    }
                if (previous == null || changed > Math.max(2, grid.length / 3000)) {
                    if (!dirty)
                        changedAt = android.os.SystemClock.elapsedRealtime();
                    previous = grid;
                    dirty = true;
                    int bytes = cropWidth * cropHeight * 4;
                    if (pixels == null || pixels.capacity() != bytes)
                        pixels = ByteBuffer.allocateDirect(bytes);
                    pixels.clear();
                    int limit = src.limit();
                    for (int row = 0; row < cropHeight; row++) {
                        int at = (row + y) * stride + x * 4;
                        src.limit(limit).position(at).limit(at + cropWidth * 4);
                        pixels.put(src);
                    }
                    if (android.os.SystemClock.elapsedRealtime() - changedAt < 2000)
                        return null;
                }
            }
        }
        if (!dirty)
            return null;
        dirty = false;
        long begin = android.os.SystemClock.elapsedRealtime();
        String text = ocr.read(pixels, cropWidth, cropHeight);
        HostConnection.settings(context)
            .edit()
            .putLong("ocrMs." + ocr.engine, android.os.SystemClock.elapsedRealtime() - begin)
            .apply();
        return text;
    }
    public void close() {
        projection.unregisterCallback(callback);
        if (display != null) {
            display.release();
            display = null;
        }
        if (reader != null) {
            reader.close();
            reader = null;
        }
        projection.stop();
        ocr.close();
    }
}
