package org.gamesentenceminer.remote;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.media.projection.*;
import android.os.*;
import java.util.UUID;
import org.json.JSONObject;

public final class OfflineService extends Service {
    static volatile boolean running;
    private static final int ID = 723;
    private HandlerThread thread;
    private Handler worker;
    private FloatingFeed floating;
    private OfflineFrames frames;
    private String game, title, last = "", session;
    private long seq;
    private volatile boolean stopping;
    private boolean standaloneOcr;
    private FloatingStats stats;
    private long statsRevision = -1;
    private String statsSession;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final SharedPreferences.OnSharedPreferenceChangeListener preferencesChanged = (prefs, key) -> {
        if ("liteFloating".equals(key) && floating != null) floating.sync();
        if ("liteStats".equals(key) && stats != null) stats.sync();
        if (("crop." + game).equals(key)) worker.post(() -> {
            if (!stopping && frames != null) frames.setCrop(DialogueRegion.read(prefs, game));
        });
    };

    public void onCreate() {
        super.onCreate();
        thread = new HandlerThread("gsm-offline");
        thread.start();
        worker = new Handler(thread.getLooper());
    }
    public int onStartCommand(Intent intent, int flags, int id) {
        if (intent == null || "stop".equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running)
            return START_NOT_STICKY;
        game = intent.getStringExtra("game");
        title = intent.getStringExtra("title");
        boolean ocr = intent.hasExtra("projection");
        standaloneOcr = ocr && intent.getBooleanExtra("standaloneOcr", false);
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(
            new NotificationChannel("offline", "Offline reading", NotificationManager.IMPORTANCE_LOW));
        Intent read = new Intent(this, ReaderActivity.class).putExtra("localGame", game);
        int pf = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Notification n = new Notification.Builder(this, "offline")
                             .setSmallIcon(R.drawable.ic_feed)
                             .setContentTitle(title)
                             .setContentText(ocr ? "Reading the selected dialogue region"
                                                 : "Reading GameNative text hooks")
                             .setContentIntent(PendingIntent.getActivity(this, ID, read, pf))
                             .setOngoing(true)
                             .addAction(new Notification.Action
                                     .Builder(null, "Stop",
                                         PendingIntent.getService(this, ID,
                                             new Intent(this, OfflineService.class).setAction("stop"), pf))
                                     .build())
                             .build();
        int type = ocr                    ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            : Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                                          : 0;
        startForeground(ID, n, type);
        running = true;
        HostConnection.settings(this).edit().remove("offlineError").apply();
        floating = new FloatingFeed(this, game);
        floating.sync();
        stats = new FloatingStats(this);
        stats.sync();
        HostConnection.settings(this).registerOnSharedPreferenceChangeListener(preferencesChanged);
        worker.post(() -> {
            try {
                if (ocr) {
                    LocalOcr engine = new LocalOcr(this, intent.getStringExtra("engine"));
                    MediaProjection projection;
                    try {
                        projection = getSystemService(MediaProjectionManager.class)
                                         .getMediaProjection(
                                             Activity.RESULT_OK, intent.getParcelableExtra("projection"));
                    } catch (Exception e) {
                        engine.close();
                        throw e;
                    }
                    frames = new OfflineFrames(this, worker, projection, engine,
                        DialogueRegion.read(HostConnection.settings(this), game), this::stopSelf);
                    frames.start();
                }
                tick.run();
            } catch (Exception e) {
                fail(e);
            }
        });
        return START_NOT_STICKY;
    }
    private void fail(Exception e) {
        HostConnection.settings(this).edit().putString("offlineError", HostConnection.message(e)).apply();
        stopSelf();
    }
    private JSONObject gameState() throws Exception {
        GameFolder folder = new GameFolder(this);
        android.net.Uri state = folder.children(folder.subdir("state")).get(game + ".json");
        if (state == null)
            return new JSONObject();
        return folder.read(state);
    }
    private String currentSession(JSONObject info) throws Exception {
        long age = System.currentTimeMillis() - info.optLong("heartbeat", 0);
        return info.optBoolean("running") && age >= -5000 && age < 15000
                && info.optString("engine").equals("ocr")
            ? info.getString("session")
            : null;
    }
    private JSONObject bundledStats;
    private org.json.JSONArray ignorePrefixes;
    private String lastOptions;
    private long nextStatsBoundary;
    private void updateStats(JSONObject info) throws Exception {
        String current = info.optBoolean("running") ? info.optString("session") : "";
        LocalHistory history = LocalHistory.get(this);
        long revision = history.revision.get();
        if (bundledStats == null) {
            GameFolder folder = new GameFolder(this);
            android.net.Uri seed = folder.children(folder.root()).get("live-stats.json");
            bundledStats = seed == null ? new JSONObject() : folder.read(seed);
        }
        String options = HostConnection.settings(this).getString("liteWidgetSettings",bundledStats.toString());
        long now = System.currentTimeMillis();
        if (revision == statsRevision && current.equals(statsSession) && options.equals(lastOptions) && now < nextStatsBoundary) return;
        JSONObject settings = new JSONObject(options);
        String totals = ReadingPace.label(history.getReadableDatabase(),game,current,settings,now);
        if ("today".equals(settings.optString("scope"))) {
            java.time.ZonedDateTime start = java.time.Instant.ofEpochMilli(ReadingPace.dayStart(now,settings)).atZone(java.time.ZoneId.systemDefault());
            nextStatsBoundary = start.toLocalDate().plusDays(1).atTime(Math.max(0,Math.min(23,settings.optInt("day_rollover_hour",4))),0).atZone(start.getZone()).toInstant().toEpochMilli();
        } else {
            long last = android.database.DatabaseUtils.longForQuery(history.getReadableDatabase(),
                "SELECT coalesce(max(at),0) FROM lines WHERE game=? AND session=?",new String[]{game,current});
            long expiry=last+(long)(1000*settings.optDouble("session_gap_seconds",1800))+1;
            nextStatsBoundary=now<expiry ? expiry : Long.MAX_VALUE;
        }
        statsSession = current; statsRevision = revision; lastOptions = options;
        main.post(() -> { if (!stopping) stats.update(totals); });
    }
    private final Runnable tick = new Runnable() {
        public void run() {
            if (stopping)
                return;
            try {
                HistorySync.ingest(OfflineService.this);
                boolean showStats = HostConnection.settings(OfflineService.this).getBoolean("liteStats", false);
                JSONObject info = frames != null || showStats ? gameState() : null;
                if (showStats) updateStats(info);
                if (frames != null) {
                    String active = standaloneOcr
                        ? (session != null ? session : UUID.randomUUID().toString())
                        : currentSession(info);
                    if (active != null) {
                        if (!active.equals(session)) {
                            session = active;
                            seq = 0;
                            last = "";
                        }
                        boolean paused = RegionPickerService.editing || (floating != null && floating.isPanelOpen());
                        String text = paused ? null : frames.sample();
                        if (text != null && !text.equals(last)) {
                            if (ignorePrefixes == null) ignorePrefixes = new GameFolder(OfflineService.this).ignoredPrefixes(game);
                            if (!text.isEmpty() && !GameFolder.ignored(text,ignorePrefixes)) {
                                LocalHistory.get(OfflineService.this)
                                    .add(new JSONObject()
                                            .put("v", 1)
                                            .put("id", UUID.randomUUID())
                                            .put("session", session)
                                            .put("game", game)
                                            .put("title", title)
                                            .put("seq", seq++)
                                            .put("at", System.currentTimeMillis())
                                            .put("text", text));
                                HistorySync.schedule(OfflineService.this);
                            }
                            last = text;
                        }
                    } else if (session != null) {
                        stopSelf();
                        return;
                    }
                }
                worker.postDelayed(this, frames == null ? 2000 : 500);
            } catch (Exception e) {
                fail(e);
            }
        }
    };
    public IBinder onBind(Intent intent) {
        return null;
    }
    @Override public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        if (floating != null) floating.reposition();
    }
    public void onDestroy() {
        stopping = true;
        HostConnection.settings(this).unregisterOnSharedPreferenceChangeListener(preferencesChanged);
        if (stats != null) stats.remove();
        worker.removeCallbacks(tick);
        worker.post(() -> {
            try {
                if (frames != null)
                    frames.close();
            } finally {
                thread.quitSafely();
            }
        });
        if (floating != null)
            floating.remove();
        running = false;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
