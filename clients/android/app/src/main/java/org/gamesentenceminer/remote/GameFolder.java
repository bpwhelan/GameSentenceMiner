package org.gamesentenceminer.remote;

import static android.provider.DocumentsContract.Document.*;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import org.json.JSONObject;

/** All guest files are reached through the user's persistable directory grant. */
final class GameFolder {
    final Context context;
    final Uri tree;
    GameFolder(Context context) throws IOException {
        this.context = context;
        String saved = HostConnection.settings(context).getString("liteFolder", "");
        if (saved.isEmpty())
            throw new IOException("Choose the GSM-Lite folder first.");
        tree = Uri.parse(saved);
    }
    Uri root() {
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
    }
    Map<String, Uri> children(Uri parent) throws IOException {
        Map<String, Uri> result = new LinkedHashMap<>();
        Uri list =
            DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(parent));
        try (Cursor c = context.getContentResolver().query(
                 list, new String[] {COLUMN_DISPLAY_NAME, COLUMN_DOCUMENT_ID}, null, null, null)) {
            if (c == null)
                throw new IOException("Folder is unavailable.");
            while (c.moveToNext())
                result.put(c.getString(0), DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(1)));
        }
        return result;
    }
    Uri subdir(String name) throws IOException {
        Uri dir = children(root()).get(name);
        if (dir == null && (name.equals("state") || name.equals("journal"))
            && children(root()).containsKey("profiles"))
            dir = DocumentsContract.createDocument(context.getContentResolver(), root(), MIME_TYPE_DIR, name);
        if (dir == null)
            throw new IOException("Missing " + name + " in GSM-Lite. Check the folder and package.");
        return dir;
    }
    JSONObject read(Uri file) throws Exception {
        try (InputStream stream = context.getContentResolver().openInputStream(file);
            ByteArrayOutputStream data = new ByteArrayOutputStream()) {
            if (stream == null)
                throw new IOException("File unavailable.");
            byte[] bytes = new byte[8192];
            int n;
            while ((n = stream.read(bytes)) != -1) {
                if (data.size() + n > 256 * 1024)
                    throw new IOException("Dialogue file exceeds limit.");
                data.write(bytes, 0, n);
            }
            return new JSONObject(data.toString("UTF-8"));
        }
    }
    void choose(String game, String engine, String function) throws Exception {
        choose(game, new JSONObject().put("engine", engine).put("function", function));
    }
    void choose(String game, JSONObject choice) throws Exception {
        if (!game.matches("[a-zA-Z0-9_-]{1,80}"))
            throw new IOException("Invalid profile name.");
        Uri dir = subdir("state");
        String name = game + ".choice";
        Uri dest = children(dir).get(name);
        if (dest == null)
            dest = DocumentsContract.createDocument(
                context.getContentResolver(), dir, "application/octet-stream", name);
        if (dest == null)
            throw new IOException("Could not create hook preference.");
        try (OutputStream out = context.getContentResolver().openOutputStream(dest, "wt")) {
            if (out == null)
                throw new IOException("Cannot save hook preference.");
            out.write(choice.toString().getBytes(StandardCharsets.UTF_8));
        }
    }
    org.json.JSONArray ignoredPrefixes(String game) throws Exception {
        Uri file = children(subdir("profiles")).get(game + ".json");
        org.json.JSONArray values = file == null ? null : read(file).optJSONArray("ignorePrefixes");
        return values != null ? values : new org.json.JSONArray();
    }
    static boolean ignored(String text, org.json.JSONArray prefixes) {
        for (int i=0; i<prefixes.length(); i++) {
            String prefix=prefixes.optString(i);
            if (!prefix.isEmpty() && text.startsWith(prefix)) return true;
        }
        return false;
    }
    int ingest(LocalHistory db) throws Exception {
        int count = 0;
        String issue = null;
        Map<String,org.json.JSONArray> filters = new java.util.HashMap<>();
        for (Map.Entry<String, Uri> entry : children(subdir("journal")).entrySet()) {
            if (!entry.getKey().matches("[0-9a-fA-F-]{36}\\.json"))
                continue;
            JSONObject row;
            try {
                row = read(entry.getValue());
                if (!entry.getKey().equals(row.getString("id") + ".json"))
                    throw new IOException("Dialogue filename and event ID differ.");
                String game = row.getString("game");
                if (!filters.containsKey(game)) filters.put(game,ignoredPrefixes(game));
                if (!ignored(row.getString("text"),filters.get(game))) db.add(row);
                // Only remove a completed event after local SQLite has committed it.
                DocumentsContract.deleteDocument(context.getContentResolver(), entry.getValue());
                count++;
            } catch (FileNotFoundException removed) {
                continue;
            } catch (Exception e) {
                issue = entry.getKey() + " retained: " + HostConnection.message(e);
            }
        }
        HostConnection.settings(context).edit().putString("journalIssue", issue).apply();
        return count;
    }
}
