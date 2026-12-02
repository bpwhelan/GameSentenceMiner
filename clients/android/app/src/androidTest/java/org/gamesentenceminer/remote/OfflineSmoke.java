package org.gamesentenceminer.remote;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.graphics.*;
import android.os.Bundle;
import java.nio.ByteBuffer;
import java.util.UUID;
import org.json.*;

/** Run on a disposable device after granting GSM-Lite folder access and installing its assets. */
public final class OfflineSmoke extends Instrumentation {
    private int hostPort;
    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        hostPort = Integer.parseInt(arguments.getString("hostPort", "0"));
        start();
    }
    @Override
    public void onStart() {
        Bundle report = new Bundle();
        try {
            Context ctx = getTargetContext();
            GameFolder folder = new GameFolder(ctx);
            int assets = OfflineAssets.install(ctx);
            if (assets != 6)
                throw new AssertionError("Full offline pack is required.");
            report.putInt("assets", assets);
            String id = UUID.randomUUID().toString();
            JSONObject row = new JSONObject()
                                 .put("v", 1)
                                 .put("id", id)
                                 .put("game", "gsm-test-" + id)
                                 .put("title", "GSM offline smoke")
                                 .put("session", UUID.randomUUID())
                                 .put("seq", 0)
                                 .put("text", "日本語を読む")
                                 .put("at", System.currentTimeMillis());
            android.net.Uri file = android.provider.DocumentsContract.createDocument(
                ctx.getContentResolver(), folder.subdir("journal"), "application/json", id + ".json");
            try (java.io.OutputStream out = ctx.getContentResolver().openOutputStream(file)) {
                out.write(row.toString().getBytes("UTF-8"));
            }
            HistorySync.ingest(ctx);
            LocalHistory db = LocalHistory.get(ctx);
            db.add(row);
            if (!db.feed(row.getString("game")).toString().contains(id))
                throw new AssertionError("Journal did not reach reader");
            if (folder.children(folder.subdir("journal")).containsKey(id + ".json"))
                throw new AssertionError("Committed journal was not removed");
            long copies = android.database.DatabaseUtils.longForQuery(
                db.getReadableDatabase(), "SELECT COUNT(*) FROM lines WHERE id=?", new String[] {id});
            if (copies != 1)
                throw new AssertionError("Duplicate local dialogue");
            JSONArray candidates = new JSONArray().put(new JSONObject()
                    .put("surface", "読んだ")
                    .put("term", "読む")
                    .put("inflected", true)
                    .put("rules", new JSONArray().put("v5")));
            JSONObject found = OfflineAssets.lookup(ctx, candidates);
            if (found.getJSONArray("results").length() == 0)
                throw new AssertionError("Missing dictionary entry");
            report.putString("lookup", "読んだ → 読む");
            if (hostPort != 0) {
                android.content.SharedPreferences prefs = HostConnection.settings(ctx);
                String address = prefs.getString("address", "");
                int port = prefs.getInt("port", 7279);
                try {
                    prefs.edit().putString("address", "127.0.0.1").putInt("port", hostPort).commit();
                    HistorySync.call(ctx, "pair", new JSONObject());
                    String library =
                        HistorySync.call(ctx, "historyGames", new JSONObject()).getString("library");
                    String dest =
                        HistorySync
                            .call(ctx, "historyCreate",
                                new JSONObject().put("library", library).put("title", "Smoke fixture"))
                            .getString("id");
                    db.map(row.getString("game"), library, dest);
                    try {
                        HistorySync.flush(ctx, () -> false);
                        throw new AssertionError("Expected lost acknowledgement");
                    } catch (java.io.IOException disconnected) { /* Host drops the reply after commit. */ }
                    HistorySync.flush(ctx, () -> false);
                    if (android.database.DatabaseUtils.longForQuery(
                            db.getReadableDatabase(), "SELECT sent FROM lines WHERE id=?", new String[] {id})
                        != 1)
                        throw new AssertionError("No durable acknowledgement");
                    report.putString("wire", "signed retry acknowledged");
                } finally {
                    prefs.edit().putString("address", address).putInt("port", port).commit();
                }
            }
            Bitmap image = Bitmap.createBitmap(640, 100, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(image);
            canvas.drawColor(Color.WHITE);
            Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            paint.setColor(Color.BLACK);
            paint.setTextSize(48);
            canvas.drawText("日本語を読む", 30, 68, paint);
            ByteBuffer frame = ByteBuffer.allocateDirect(image.getByteCount());
            image.copyPixelsToBuffer(frame);
            image.recycle();
            for (String engine : new String[] {"meikiocr", "mida_vocr", "mlkit"}) {
                try (LocalOcr ocr = new LocalOcr(ctx, engine)) {
                    long start = android.os.SystemClock.elapsedRealtime();
                    String result = ocr.read(frame, 640, 100);
                    report.putString(
                        engine, result + " (" + (android.os.SystemClock.elapsedRealtime() - start) + " ms)");
                    if (!result.contains("日本語"))
                        throw new AssertionError(engine + " could not read the fixture: " + result);
                }
            }
            finish(Activity.RESULT_OK, report);
        } catch (Throwable e) {
            report.putString("error", android.util.Log.getStackTraceString(e));
            finish(Activity.RESULT_CANCELED, report);
        }
    }
}
