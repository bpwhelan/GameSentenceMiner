package org.gamesentenceminer.remote;

import android.content.Context;
import android.graphics.Bitmap;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.*;
import com.google.mlkit.vision.text.japanese.JapaneseTextRecognizerOptions;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;

final class LocalOcr implements AutoCloseable {
    final String engine;
    final File root;
    private TextRecognizer mlkit;

    LocalOcr(Context ctx, String engine) throws IOException {
        this.engine = engine;
        root = OfflineAssets.root(ctx);
        if (engine.equals("mlkit"))
            mlkit = TextRecognition.getClient(new JapaneseTextRecognizerOptions.Builder().build());
        else {
            if (!engine.equals("meikiocr") && !engine.equals("mida_vocr"))
                throw new IOException("Unknown OCR engine.");
            String[] required = engine.equals("meikiocr")
                ? new String[] {"ocr/meiki.text.detect.v0.1.320x192.onnx",
                      "ocr/meiki.text.rec.v0.960x32.onnx", "ocr/meiki.text.rec.v0.vertical.32x480.onnx"}
                : new String[] {"ocr/mida_l_alpha_v0.0.2.onnx", "vocr/large-fast.onnx"};
            for (String file : required)
                if (!new File(root, file).isFile())
                    throw new IOException("Install offline models first. Missing " + file);
            try {
                android.system.Os.setenv("HOME", root.toString(), false);
            } catch (Exception ignored) {
            }
            try {
                System.loadLibrary("gsm_android_ocr");
            } catch (UnsatisfiedLinkError e) {
                throw new IOException("Native OCR is unavailable for this CPU.", e);
            }
        }
    }
    static native String recognize(String root, String engine, ByteBuffer pixels, int width, int height);
    static native void release();
    String read(ByteBuffer pixels, int width, int height) throws Exception {
        pixels.rewind();
        if (mlkit == null)
            return recognize(root.toString(), engine, pixels, width, height).trim();
        Bitmap b = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        try {
            b.copyPixelsFromBuffer(pixels);
            return Tasks.await(mlkit.process(InputImage.fromBitmap(b, 0))).getText().trim();
        } finally {
            b.recycle();
        }
    }
    public void close() {
        if (mlkit == null)
            release();
        else
            mlkit.close();
    }
}
