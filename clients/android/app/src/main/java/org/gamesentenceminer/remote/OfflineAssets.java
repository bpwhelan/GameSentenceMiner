package org.gamesentenceminer.remote;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import java.io.*;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.*;
import org.json.*;

final class OfflineAssets {
    static final Set<String> FILES = new HashSet<>(
        Arrays.asList("dictionary.db", "meiki.text.detect.v0.1.320x192.onnx", "meiki.text.rec.v0.960x32.onnx",
            "meiki.text.rec.v0.vertical.32x480.onnx", "mida_l_alpha_v0.0.2.onnx", "large-fast.onnx"));
    static File root(Context ctx) {
        return new File(ctx.getFilesDir(), "offline");
    }
    static synchronized int install(Context ctx) throws Exception {
        GameFolder folder = new GameFolder(ctx);
        Map<String, Uri> files = folder.children(folder.subdir("assets"));
        if (!files.containsKey("manifest.json"))
            throw new IOException("Missing offline asset manifest.");
        JSONObject hashes = folder.read(files.get("manifest.json"));
        int installed = 0;
        for (String name : FILES) {
            if (!hashes.has(name))
                continue;
            if (!files.containsKey(name))
                throw new IOException("Missing " + name);
            File root = root(ctx);
            File dir = name.equals("dictionary.db")
                ? root
                : new File(root, name.equals("large-fast.onnx") ? "vocr" : "ocr");
            Files.createDirectories(dir.toPath());
            File pending = File.createTempFile("install-", ".part", dir);
            try {
                MessageDigest hash = MessageDigest.getInstance("SHA-256");
                try (InputStream src = ctx.getContentResolver().openInputStream(files.get(name));
                    FileOutputStream dst = new FileOutputStream(pending)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = src.read(buf)) != -1) {
                        dst.write(buf, 0, n);
                        hash.update(buf, 0, n);
                    }
                    dst.getFD().sync();
                }
                StringBuilder actual = new StringBuilder();
                for (byte b : hash.digest()) actual.append(String.format(Locale.ROOT, "%02x", b));
                if (!actual.toString().equals(hashes.getString(name)))
                    throw new IOException("Checksum mismatch for " + name);
                if (name.equals("dictionary.db")) {
                    try (SQLiteDatabase db = SQLiteDatabase.openDatabase(
                             pending.toString(), null, SQLiteDatabase.OPEN_READONLY);
                        Cursor check = db.rawQuery(
                            "SELECT expression,reading,rules,glossary FROM terms LIMIT 1", null)) {
                        if (!check.moveToFirst())
                            throw new IOException("Empty dictionary.");
                    }
                }
                Files.move(pending.toPath(), new File(dir, name).toPath(),
                    StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
                installed++;
            } finally {
                pending.delete();
            }
        }
        if (hashes.has("meiki.text.detect.v0.1.320x192.onnx")) {
            File config = new File(root(ctx), "ocr/meikiocr/selection.json");
            Files.createDirectories(config.getParentFile().toPath());
            Files.write(config.toPath(), "{\"model\":\"small\"}".getBytes("UTF-8"));
        }
        return installed;
    }
    static JSONObject lookup(Context ctx, JSONArray candidates) throws Exception {
        File path = new File(root(ctx), "dictionary.db");
        if (!path.isFile())
            throw new IOException("Install the offline dictionary from Offline games.");
        JSONArray results = new JSONArray();
        Set<String> seen = new HashSet<>();
        String matched = null;
        try (SQLiteDatabase db =
                 SQLiteDatabase.openDatabase(path.toString(), null, SQLiteDatabase.OPEN_READONLY)) {
            for (int i = 0; i < Math.min(600, candidates.length()) && results.length() < 24; i++) {
                JSONObject q = candidates.getJSONObject(i);
                String surface = q.getString("surface"), term = q.getString("term");
                if (matched != null && !surface.equals(matched))
                    break;
                JSONArray expected = q.getJSONArray("rules");
                try (Cursor c = db.rawQuery("SELECT expression,reading,rules,glossary,rowid FROM terms WHERE "
                                            + "expression=? OR reading=? LIMIT 64",
                         new String[] {term, term})) {
                    while (c.moveToNext() && results.length() < 24) {
                        if (q.optBoolean("inflected")) {
                            List<String> rules = Arrays.asList(c.getString(2).split(" "));
                            boolean valid = false;
                            for (int j = 0; j < expected.length(); j++)
                                if (rules.contains(expected.getString(j))) {
                                    valid = true;
                                    break;
                                }
                            if (!valid)
                                continue;
                        }
                        if (!seen.add(c.getString(4)))
                            continue;
                        matched = surface;
                        JSONObject gloss =
                            new JSONObject().put("dictionary", "JMdict").put("glossary", c.getString(3));
                        JSONObject entry = new JSONObject()
                                               .put("expression", c.getString(0))
                                               .put("reading", c.getString(1))
                                               .put("glossaries", new JSONArray().put(gloss))
                                               .put("frequencies", new JSONArray())
                                               .put("pitches", new JSONArray());
                        results.put(new JSONObject().put("matched", surface).put("term", entry));
                    }
                }
            }
        }
        return new JSONObject().put("reader", "local").put("results", results).put("styles", new JSONArray());
    }
}
