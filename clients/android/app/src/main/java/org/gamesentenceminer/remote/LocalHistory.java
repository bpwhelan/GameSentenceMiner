package org.gamesentenceminer.remote;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.*;
import java.io.IOException;
import java.time.Instant;
import java.util.UUID;
import org.json.*;

final class LocalHistory extends SQLiteOpenHelper {
    final java.util.concurrent.atomic.AtomicLong revision = new java.util.concurrent.atomic.AtomicLong();
    private static LocalHistory instance;
    static synchronized LocalHistory get(Context ctx) {
        if (instance == null)
            instance = new LocalHistory(ctx.getApplicationContext());
        return instance;
    }
    private LocalHistory(Context ctx) {
        super(ctx, "local-dialogue.db", null, 1);
        setWriteAheadLoggingEnabled(true);
    }
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE lines(id TEXT PRIMARY KEY,game TEXT NOT NULL,title TEXT NOT NULL,session "
                   + "TEXT NOT NULL,seq INTEGER NOT NULL,at INTEGER NOT NULL,text TEXT NOT NULL,sent INTEGER "
                   + "NOT NULL DEFAULT 0)");
        db.execSQL("CREATE INDEX feed ON lines(game,at,seq)");
        db.execSQL("CREATE INDEX queue ON lines(sent,game,at)");
        db.execSQL("CREATE TABLE mapping(game TEXT PRIMARY KEY,library TEXT NOT NULL,dest TEXT NOT NULL)");
    }
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int version) {
        throw new IllegalStateException("Unsupported local history version");
    }
    void add(JSONObject row) throws Exception {
        String id = UUID.fromString(row.getString("id")).toString(),
               session = UUID.fromString(row.getString("session")).toString();
        String game = row.getString("game"), text = row.getString("text");
        if (row.getInt("v") != 1 || !game.matches("[A-Za-z0-9_-]{1,80}") || text.trim().isEmpty()
            || text.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 32768 || row.getLong("seq") < 0
            || row.getLong("at") <= 0)
            throw new IOException("Invalid dialogue event.");
        getWritableDatabase().execSQL(
            "INSERT OR IGNORE INTO lines(id,game,title,session,seq,at,text) VALUES(?,?,?,?,?,?,?)",
            new Object[] {
                id, game, row.getString("title"), session, row.getLong("seq"), row.getLong("at"), text});
        revision.incrementAndGet();
    }
    String summary(String game) {
        try (Cursor c = getReadableDatabase().rawQuery(
                 "SELECT coalesce(sum(length(text)),0),coalesce(sum(1-sent),0) FROM lines WHERE game=?",
                 new String[] {game})) {
            c.moveToFirst();
            return c.getLong(0) + " characters saved  ·  " + c.getLong(1) + " pending";
        }
    }
    int pending() {
        return (int) android.database.DatabaseUtils.longForQuery(
            getReadableDatabase(), "SELECT count(*) FROM lines WHERE sent=0", null);
    }
    JSONObject feed(String game) throws JSONException {
        JSONArray lines = new JSONArray();
        try (Cursor c =
                 getReadableDatabase().rawQuery("SELECT id,text,at FROM (SELECT * FROM lines WHERE game=? "
                                                + "ORDER BY at DESC,seq DESC LIMIT 100) ORDER BY at,seq",
                     new String[] {game})) {
            while (c.moveToNext())
                lines.put(new JSONObject()
                        .put("id", c.getString(0))
                        .put("text", c.getString(1))
                        .put("capturedAt", Instant.ofEpochMilli(c.getLong(2)).toString()));
        }
        return new JSONObject().put("lines", lines);
    }
    void map(String game, String library, String dest) {
        getWritableDatabase().execSQL(
            "INSERT OR REPLACE INTO mapping VALUES(?,?,?)", new Object[] {game, library, dest});
    }
    boolean hasMappedPending() {
        return android.database.DatabaseUtils.longForQuery(getReadableDatabase(),
            "SELECT EXISTS(SELECT 1 FROM mapping m JOIN lines l ON l.game=m.game WHERE l.sent=0)", null) != 0;
    }
    JSONObject batch(String library) throws JSONException {
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor m = db.rawQuery("SELECT m.game,m.library,m.dest FROM mapping m WHERE m.library=? AND EXISTS(SELECT 1 "
                                    + "FROM lines l WHERE l.game=m.game AND l.sent=0) ORDER BY game LIMIT 1",
                 new String[]{library})) {
            if (!m.moveToFirst())
                return null;
            JSONArray events = new JSONArray();
            int size = 0;
            try (Cursor c = db.rawQuery("SELECT id,session,seq,at,text FROM lines WHERE game=? AND sent=0 "
                                        + "ORDER BY at,seq LIMIT 64",
                     new String[] {m.getString(0)})) {
                while (c.moveToNext()) {
                    JSONObject e = new JSONObject()
                                       .put("id", c.getString(0))
                                       .put("session", c.getString(1))
                                       .put("seq", c.getLong(2))
                                       .put("at", c.getLong(3))
                                       .put("text", c.getString(4));
                    size += e.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8).length + 1;
                    if (size > 105000 && events.length() > 0)
                        break;
                    events.put(e);
                }
            }
            return new JSONObject()
                .put("library", m.getString(1))
                .put("gameId", m.getString(2))
                .put("events", events);
        }
    }
    void acknowledge(JSONObject batch, JSONObject reply) throws Exception {
        JSONArray ack = reply.getJSONArray("ack"), events = batch.getJSONArray("events");
        if (!batch.getString("library").equals(reply.optString("library")) || events.length() != ack.length())
            throw new IOException("Incomplete desktop acknowledgement.");
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            for (int i = 0; i < ack.length(); i++) {
                String id = events.getJSONObject(i).getString("id");
                if (!id.equals(ack.getString(i)))
                    throw new IOException("Unexpected desktop acknowledgement.");
                db.execSQL("UPDATE lines SET sent=1 WHERE id=?", new Object[] {id});
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        revision.incrementAndGet();
    }
}
