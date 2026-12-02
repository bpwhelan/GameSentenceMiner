package org.gamesentenceminer.remote;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.time.*;
import org.json.*;

/** Both offline scopes use the same native calculation as the desktop live stats widget. */
final class ReadingPace {
    private static native String values(String rows, String game, String session, String settings, long now);
    static long dayStart(long now, JSONObject settings) {
        int hour = Math.max(0, Math.min(23, settings.optInt("day_rollover_hour", 4)));
        ZonedDateTime local = Instant.ofEpochMilli(now).atZone(ZoneId.systemDefault());
        LocalDate date = local.toLocalDate();
        if (local.getHour() < hour)
            date = date.minusDays(1);
        return date.atTime(hour, 0).atZone(local.getZone()).toInstant().toEpochMilli();
    }
    static String label(SQLiteDatabase db, String game, String session, JSONObject settings, long now)
        throws JSONException {
        boolean today = "today".equals(settings.optString("scope"));
        String query = today ? "at >= ? AND at <= ?" : "game = ? AND session = ? AND at <= ?";
        String[] args = today ? new String[] {Long.toString(dayStart(now, settings)), Long.toString(now)}
                              : new String[] {game, session, Long.toString(now)};
        JSONArray rows = new JSONArray();
        try (Cursor cursor = db.rawQuery(
                 "SELECT id,game,session,at,text FROM lines WHERE " + query + " ORDER BY at,seq,id", args)) {
            while (cursor.moveToNext()) {
                String key = cursor.getString(1), text = cursor.getString(4);
                rows.put(new JSONArray()
                        .put(cursor.getString(0))
                        .put(key)
                        .put(cursor.getString(2))
                        .put(cursor.getLong(3))
                        .put(text));
            }
        }
        try {
            System.loadLibrary("gsm_android_ocr");
            JSONObject result =
                new JSONObject(values(rows.toString(), game, session, settings.toString(), now));
            long rate = result.getLong("chars_per_hour");
            return (rate == 0 ? "—" : String.valueOf(rate)) + " CPH  ·  " + result.getLong("total_characters")
                + " chars";
        } catch (UnsatisfiedLinkError missing) {
            return "Stats unavailable";
        }
    }
}
