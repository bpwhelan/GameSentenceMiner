package org.gamesentenceminer.remote;

import android.app.*;
import android.content.*;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.*;
import android.widget.*;
import java.io.IOException;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.*;

public final class OfflineActivity extends Activity {
    private static final int TREE = 81, PROJECTION = 82, OVERLAY = 83;
    static final String ACTION_START_OCR = "org.gamesentenceminer.remote.action.START_OCR";
    static final String ACTION_STOP_OCR = "org.gamesentenceminer.remote.action.STOP_OCR";
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private SharedPreferences prefs;
    private OfflineScreen screen;
    private String game, title, pendingOverlay, sourceEngine, targetPackage;
    private boolean updating, configured, standaloneOcr, autoFinishAfterStart;
    private long pageRevision = -1;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable controls = new Runnable() {
        public void run() {
            boolean running = OfflineService.running;
            String state = !configured ? "Setup needed" : running ? "Reader active" : "Ready to read";
            String action = !configured        ? "Choose folder"
                : running                      ? "Stop reader"
                : "ocr".equals(sourceEngine) ? "Start screen OCR"
                                               : "Start reader";
            if (!state.contentEquals(screen.state.getText()))
                screen.state.setText(state);
            if (!action.contentEquals(screen.capture.getText()))
                screen.capture.setText(action);
            long revision = LocalHistory.get(OfflineActivity.this).revision.get();
            if (configured && revision != pageRevision) {
                pageRevision = revision;
                task(OfflineActivity.this::refreshSummary);
            }
            screen.changeProfile.setEnabled(configured && !running);
            screen.folder.setEnabled(!running);
            main.postDelayed(this, 650);
        }
    };

    public void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = HostConnection.settings(this);
        game = prefs.getString("liteGame", "eve-r");
        title = prefs.getString("liteTitle", "EVE burst error R");
        configured = prefs.contains("liteFolder");
        pendingOverlay = state == null ? null : state.getString("overlay");
        screen = new OfflineScreen(this);
        screen.expand(state != null ? state.getBoolean("setup") : !configured);
        screen.title.setText(configured ? title : "Connect your game folder");
        screen.capture.setOnClickListener(v -> {
            if (!configured)
                chooseFolder();
            else if (OfflineService.running)
                stopService(new Intent(this, OfflineService.class));
            else if ("ocr".equals(sourceEngine))
                ocr();
            else
                start(false, null);
        });
        screen.saved.setOnClickListener(v -> task(() -> {
            if (configured)
                HistorySync.ingest(this);
            ui(() -> startActivity(new Intent(this, ReaderActivity.class).putExtra("localGame", game)));
        }));
        screen.reader.setOnCheckedChangeListener((v, on) -> toggle("liteFloating", on));
        screen.stats.setOnCheckedChangeListener((v, on) -> toggle("liteStats", on));
        screen.chooseSource.setOnClickListener(v -> hooks());
        screen.drawRegion.setOnClickListener(v -> overlay("region"));
        screen.link.setOnClickListener(v -> link());
        screen.sync.setOnClickListener(v -> task(() -> {
            HistorySync.ingest(this);
            HistorySync.flush(this, () -> false);
            refreshSummary();
            show("Sync finished. " + LocalHistory.get(this).pending() + " lines pending.");
        }));
        screen.disclose.setOnClickListener(
            v -> screen.expand(screen.setup.getVisibility() != android.view.View.VISIBLE));
        screen.folder.setOnClickListener(v -> chooseFolder());
        screen.changeProfile.setOnClickListener(v -> profiles());
        screen.assets.setOnClickListener(
            v -> task(() -> show("Installed " + OfflineAssets.install(this) + " offline files.")));
        handleAutomationIntent(getIntent());
    }
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAutomationIntent(intent);
    }
    private void handleAutomationIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (ACTION_STOP_OCR.equals(action)) {
            stopService(new Intent(this, OfflineService.class));
            HistorySync.schedule(this);
            finish();
            return;
        }
        if (!ACTION_START_OCR.equals(action)) return;
        if (!configured) {
            show("Choose the GSM-Lite folder first.");
            return;
        }
        String reqGame = intent.getStringExtra("game");
        String reqTitleId = intent.getStringExtra("titleId");
        String reqMatchTitle = intent.getStringExtra("matchTitle");
        String reqEngine = intent.getStringExtra("engine");
        String reqReturnPkg = intent.getStringExtra("returnPackage");
        task(() -> {
            GameFolder f = new GameFolder(this);
            Map<String, Uri> profs = f.children(f.subdir("profiles"));
            String matchedKey = null;
            JSONObject matchedProf = null;
            String needle = reqMatchTitle == null ? "" : reqMatchTitle.toLowerCase(Locale.ROOT);
            for (Map.Entry<String, Uri> entry : profs.entrySet()) {
                if (!entry.getKey().matches("[A-Za-z0-9_-]{1,80}\\.json")) continue;
                String k = entry.getKey().replaceFirst("\\.json$", "");
                JSONObject p = f.read(entry.getValue());
                if (reqGame != null && !reqGame.isEmpty() && k.equals(reqGame)) {
                    matchedKey = k;
                    matchedProf = p;
                    break;
                }
                if (reqTitleId != null && !reqTitleId.isEmpty()
                    && reqTitleId.equalsIgnoreCase(p.optString("titleId", ""))) {
                    matchedKey = k;
                    matchedProf = p;
                    break;
                }
                if (!needle.isEmpty()) {
                    String pt = p.optString("title", "").toLowerCase(Locale.ROOT);
                    boolean hit = !pt.isEmpty() && (needle.contains(pt) || pt.contains(needle));
                    JSONArray aliases = p.optJSONArray("aliases");
                    if (!hit && aliases != null) {
                        for (int ai = 0; ai < aliases.length(); ai++) {
                            String a = aliases.optString(ai, "").toLowerCase(Locale.ROOT);
                            if (!a.isEmpty() && needle.contains(a)) {
                                hit = true;
                                break;
                            }
                        }
                    }
                    if (hit) {
                        matchedKey = k;
                        matchedProf = p;
                        break;
                    }
                }
            }
            if (matchedKey == null || matchedProf == null) {
                ui(this::finish);
                return;
            }
            final String fk = matchedKey;
            final String ft = matchedProf.optString("title", fk);
            final String fpkg = (reqReturnPkg != null && !reqReturnPkg.isEmpty())
                ? reqReturnPkg
                : matchedProf.optString("package", "");
            final String feng = (reqEngine != null && !reqEngine.isEmpty())
                ? reqEngine
                : prefs.getString("liteOcr", "meikiocr");
            f.choose(fk, "ocr", "");
            prefs.edit()
                .putString("liteGame", fk)
                .putString("liteTitle", ft)
                .putString("liteOcr", feng)
                .apply();
            ui(() -> {
                if (OfflineService.running) {
                    stopService(new Intent(this, OfflineService.class));
                }
                game = fk;
                title = ft;
                sourceEngine = "ocr";
                standaloneOcr = true;
                targetPackage = fpkg;
                autoFinishAfterStart = true;
                screen.title.setText(ft);
                MediaProjectionManager mpm = getSystemService(MediaProjectionManager.class);
                Intent capIntent = Build.VERSION.SDK_INT >= 34
                    ? mpm.createScreenCaptureIntent(
                        android.media.projection.MediaProjectionConfig.createConfigForDefaultDisplay())
                    : mpm.createScreenCaptureIntent();
                startActivityForResult(capIntent, PROJECTION);
            });
        });
    }
    private void chooseFolder() {
        startActivityForResult(
            new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION),
            TREE);
    }
    private void refreshSummary() {
        String key = game, summary = LocalHistory.get(this).summary(key);
        ui(() -> {
            if (key.equals(game))
                screen.summary.setText(summary);
        });
    }
    private void refreshSource() throws Exception {
        String key = game;
        GameFolder folder = new GameFolder(this);
        Map<String, Uri> files = folder.children(folder.subdir("state"));
        Uri choice = files.get(key + ".choice"), state = files.get(key + ".json");
        Uri profUri = folder.children(folder.subdir("profiles")).get(key + ".json");
        JSONObject prof = profUri == null ? new JSONObject() : folder.read(profUri);
        JSONObject saved = choice == null ? new JSONObject() : folder.read(choice);
        JSONObject live = state == null ? new JSONObject() : folder.read(state);
        boolean isStandalone = prof.optBoolean("standaloneOcr", false);
        String pkg = prof.optString("package", "");
        String defaultEngine = prof.optString("engine", "luna");
        String engine = saved.optString("engine", live.optString("engine", defaultEngine));
        String label = engine.equals("ocr") ? "Screen OCR"
            : engine.equals("textractor")   ? "Textractor"
                                            : "LunaHook";
        String hook = saved.optString("function", "");
        String detail = label + (hook.isEmpty() ? "" : "  ·  " + hook);
        ui(() -> {
            if (key.equals(game)) {
                sourceEngine = engine;
                standaloneOcr = isStandalone;
                targetPackage = pkg;
                screen.source.setText(detail);
            }
        });
    }
    private void refresh() {
        configured = prefs.contains("liteFolder");
        screen.setupDetail.setText(configured
                ? "GSM-Lite folder connected"
                : "Extract GSM-Lite.zip into Internal storage/Android/media/app.gamenative, then choose its "
                    + "GSM-Lite folder.");
        screen.title.setText(configured ? title : "Connect your game folder");
        for (android.view.View v : new android.view.View[] {screen.chooseSource, screen.drawRegion, screen.sync,
                 screen.link, screen.assets, screen.changeProfile, screen.saved})
            v.setEnabled(configured);
        screen.area.setText(prefs.contains("crop." + game) ? "Custom area saved for this game"
                                                           : "Default area · bottom of the screen");
        if (!configured) {
            screen.summary.setText("Choose your shared GSM-Lite folder to start reading.");
            return;
        }
        task(() -> {
            HistorySync.ingest(this);
            refreshSummary();
            if (LocalHistory.get(this).pending() > 0)
                HistorySync.schedule(this);
            refreshSource();
            if (prefs.contains("offlineError"))
                show(prefs.getString("offlineError", ""));
            else if (prefs.contains("journalIssue"))
                show(prefs.getString("journalIssue", ""));
        });
    }
    @Override
    protected void onResume() {
        super.onResume();
        refresh();
        updateSwitches();
        controls.run();
    }
    @Override
    protected void onPause() {
        main.removeCallbacks(controls);
        super.onPause();
    }
    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("overlay", pendingOverlay);
        state.putBoolean("setup", screen.setup.getVisibility() == android.view.View.VISIBLE);
    }
    private void updateSwitches() {
        boolean allowed = android.provider.Settings.canDrawOverlays(this);
        updating = true;
        screen.reader.setChecked(allowed && prefs.getBoolean("liteFloating", true));
        screen.stats.setChecked(allowed && prefs.getBoolean("liteStats", false));
        updating = false;
    }
    private void toggle(String key, boolean on) {
        if (updating)
            return;
        if (on)
            overlay(key);
        else
            prefs.edit().putBoolean(key, false).apply();
    }
    private void overlay(String action) {
        if (android.provider.Settings.canDrawOverlays(this)) {
            applyOverlay(action);
            return;
        }
        pendingOverlay = action;
        updateSwitches();
        try {
            startActivityForResult(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                       Uri.parse("package:" + getPackageName())),
                OVERLAY);
        } catch (ActivityNotFoundException e) {
            pendingOverlay = null;
            show("Allow GSM Remote to appear on top in Android settings.");
        }
    }
    private void applyOverlay(String action) {
        if (!"region".equals(action)) {
            prefs.edit().putBoolean(action, true).apply();
            updateSwitches();
            return;
        }
        String pkg = (targetPackage != null && !targetPackage.isEmpty()) ? targetPackage : "app.gamenative";
        Intent launch = getPackageManager().getLaunchIntentForPackage(pkg);
        if (launch == null) {
            show("Install the target app (" + pkg + ") to draw over the game.");
            return;
        }
        startService(new Intent(this, RegionPickerService.class).putExtra("game", game));
        startActivity(launch);
        Toast.makeText(this, "Open the game full screen, then tap Draw area.", Toast.LENGTH_LONG).show();
    }
    private interface Work {
        void run() throws Exception;
    }
    private void task(Work work) {
        io.execute(() -> {
            try {
                work.run();
            } catch (Exception e) {
                show(HostConnection.message(e));
            }
        });
    }
    private void ui(Runnable work) {
        runOnUiThread(() -> {
            if (!isFinishing() && !isDestroyed())
                work.run();
        });
    }
    private void show(String text) {
        ui(() -> {
            screen.feedback.setText(text);
            screen.feedback.setVisibility(android.view.View.VISIBLE);
        });
    }
    private void pick(String heading, List<String> items, java.util.function.IntConsumer selected) {
        ui(()
                -> new AlertDialog.Builder(this)
                    .setTitle(heading)
                    .setItems(items.toArray(new String[0]), (dlg, i) -> selected.accept(i))
                    .show());
    }
    private void profiles() {
        task(() -> {
            GameFolder f = new GameFolder(this);
            List<String> keys = new ArrayList<>(), titles = new ArrayList<>();
            for (Map.Entry<String, Uri> entry : f.children(f.subdir("profiles")).entrySet()) {
                if (!entry.getKey().matches("[A-Za-z0-9_-]{1,80}\\.json"))
                    continue;
                keys.add(entry.getKey().replaceFirst("\\.json$", ""));
                titles.add(f.read(entry.getValue()).getString("title"));
            }
            if (keys.isEmpty())
                throw new IOException("No game profiles found.");
            pick("Game profile", titles, i -> {
                game = keys.get(i);
                title = titles.get(i);
                screen.title.setText(title);
                prefs.edit().putString("liteGame", game).putString("liteTitle", title).apply();
                refresh();
            });
        });
    }
    private void hooks() {
        task(() -> {
            GameFolder f = new GameFolder(this);
            Uri state = f.children(f.subdir("state")).get(game + ".json");
            JSONObject info = state == null ? new JSONObject() : f.read(state);
            JSONArray hooks = info.optJSONArray("hooks");
            List<String> labels = new ArrayList<>(), names = new ArrayList<>();
            if (hooks != null && info.optBoolean("running"))
                for (int i = 0; i < hooks.length(); i++) {
                    JSONObject hook = hooks.getJSONObject(i);
                    String name = hook.getString("function");
                    names.add(name);
                    labels.add(name + "   " + hook.optString("sample"));
                }
            int count = names.size();
            String[] engines = {"luna", "textractor", "ocr"};
            labels.add("LunaHook on next launch");
            labels.add("Textractor on next launch");
            labels.add("Screen OCR on next launch");
            if (info.has("error"))
                show(info.getString("error"));
            pick("Capture source · " + title, labels, i -> task(() -> {
                String engine = i < count ? info.getString("engine") : engines[i - count];
                if (i < count) {
                    JSONObject selected = hooks.getJSONObject(i);
                    f.choose(game,
                        new JSONObject()
                            .put("engine", engine)
                            .put("function", names.get(i))
                            .put("session", info.getString("session"))
                            .put("hookId", selected.opt("id"))
                            .put("ambiguous", Collections.frequency(names, names.get(i)) > 1));
                } else {
                    f.choose(game, engine, "");
                }
                refreshSource();
                show(i < count ? "Saved dialogue hook: " + names.get(i)
                               : "Restart the GameNative game to use " + engine + ".");
            }));
        });
    }
    private boolean ready() {
        if (CaptureService.running || OfflineService.running) {
            show("Stop the current capture before starting another.");
            return false;
        }
        if (!prefs.contains("liteFolder")) {
            show("Choose the GSM-Lite folder first.");
            return false;
        }
        return true;
    }
    private void ocr() {
        if (!ready())
            return;
        String[] engines = {"meikiocr", "mida_vocr", "mlkit"};
        List<String> labels = new ArrayList<>();
        String[] names = {"MeikiOCR", "MIDA + VOCR6", "Japanese ML Kit"};
        for (int i = 0; i < engines.length; i++) {
            long ms = prefs.getLong("ocrMs." + engines[i], -1);
            labels.add(names[i] + (ms < 0 ? "" : " · last frame " + ms + " ms"));
        }
        pick("Screen OCR engine", labels, i -> task(() -> {
            new GameFolder(this).choose(game, "ocr", "");
            prefs.edit().putString("liteOcr", engines[i]).apply();
            String prompt = standaloneOcr
                ? "Share your screen (or the target app's window) to start OCR for " + title + "."
                : "Launch or restart this GameNative game with the OCR profile, then share its "
                    + "window. Capture begins when the launcher reports the game is running.";
            ui(()
                    -> new AlertDialog.Builder(this)
                        .setMessage(prompt)
                        .setNegativeButton("Cancel", null)
                        .setPositiveButton("Choose window",
                            (dlg, w)
                                -> startActivityForResult(
                                    getSystemService(MediaProjectionManager.class).createScreenCaptureIntent(),
                                    PROJECTION))
                        .show());
        }));
    }
    private void start(boolean ocr, Intent data) {
        if (!ready())
            return;
        Intent run = new Intent(this, OfflineService.class).putExtra("game", game).putExtra("title", title);
        if (ocr) {
            run.putExtra("projection", data)
                .putExtra("engine", prefs.getString("liteOcr", "meikiocr"))
                .putExtra("standaloneOcr", standaloneOcr);
        }
        startForegroundService(run);
        screen.feedback.setVisibility(android.view.View.GONE);
        if (autoFinishAfterStart) {
            autoFinishAfterStart = false;
            finish();
        } else if (ocr && standaloneOcr && targetPackage != null && !targetPackage.isEmpty()) {
            Intent launch = getPackageManager().getLaunchIntentForPackage(targetPackage);
            if (launch != null) startActivity(launch);
        }
    }
    private void link() {
        task(() -> {
            if (prefs.getString("address", "").isEmpty())
                throw new IOException("Enter the desktop address on the connection screen first.");
            HistorySync.call(this, "pair", new JSONObject());
            JSONObject list = HistorySync.call(this, "historyGames", new JSONObject());
            JSONArray games = list.getJSONArray("games");
            String library = list.getString("library");
            String key = game, label = title;
            List<String> labels = new ArrayList<>();
            Map<String, Integer> counts = new HashMap<>();
            for (int i = 0; i < games.length(); i++)
                counts.merge(games.getJSONObject(i).getString("title"), 1, Integer::sum);
            for (int i = 0; i < games.length(); i++) {
                JSONObject row = games.getJSONObject(i);
                String name = row.getString("title");
                labels.add(counts.get(name) > 1 ? name + " · " + row.getString("id") : name);
            }
            labels.add(0, "Use or create “" + label + "”");
            pick("Desktop game for " + label, labels, i -> task(() -> {
                String dest = i == 0 ? HistorySync
                                           .call(this, "historyCreate",
                                               new JSONObject().put("library", library).put("title", label))
                                           .getString("id")
                                     : games.getJSONObject(i - 1).getString("id");
                LocalHistory.get(this).map(key, library, dest);
                HistorySync.schedule(this);
                show("Linked " + label + " to the desktop library.");
            }));
        });
    }
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == OVERLAY) {
            String action = pendingOverlay;
            pendingOverlay = null;
            if (action != null && android.provider.Settings.canDrawOverlays(this))
                applyOverlay(action);
            else
                show("Allow GSM Remote to appear on top to use the in-game controls.");
            return;
        }
        if (result != RESULT_OK || data == null)
            return;
        if (request == TREE) {
            Uri uri = data.getData();
            try {
                final int access = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
                if (uri == null || (data.getFlags() & access) != access)
                    throw new IOException("Choose a GSM-Lite folder that allows reading and writing.");
                getContentResolver().takePersistableUriPermission(uri, access);
                prefs.edit().putString("liteFolder", uri.toString()).apply();
                HistorySync.schedule(this);
                refresh();
                profiles();
            } catch (Exception e) {
                show(HostConnection.message(e));
            }
        } else if (request == PROJECTION)
            start(true, data);
    }
    protected void onDestroy() {
        io.shutdown();
        super.onDestroy();
    }
}
