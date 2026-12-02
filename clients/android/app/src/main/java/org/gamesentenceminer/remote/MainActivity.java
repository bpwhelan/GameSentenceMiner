package org.gamesentenceminer.remote;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.os.Handler;
import java.net.Socket;
import java.io.IOException;
import android.widget.*;

public final class MainActivity extends Activity {
    private final Handler handler = new Handler(android.os.Looper.getMainLooper());
    private ConnectionScreen screen;
    private boolean awaitingOverlay, updatingOverlay;
    private Socket pairing;
    private Runnable afterApproval;
    private boolean resumed;
    private boolean choosing;
    private String connectionStatus;
    private final Runnable refresh = new Runnable() {
        public void run() {
            boolean active = CaptureService.running;
            updateControls(active);
            handler.postDelayed(this, 500);
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        SharedPreferences prefs = HostConnection.settings(this);
        screen = new ConnectionScreen(this, prefs);
        awaitingOverlay = state != null && state.getBoolean("awaitingOverlay");
        prefs.edit().remove("key").apply();
        screen.offline.setOnClickListener(v -> {
            String address = screen.address.getText().toString().trim();
            if (!address.isEmpty()) save();
            startActivity(new Intent(this, OfflineActivity.class));
        });
        screen.share.setOnClickListener(v -> {
            if (OfflineService.running) { connectionStatus = "Stop offline capture before sharing."; return; }
            if (CaptureService.running) {
                connectionStatus = null;
                stopService(new Intent(this, CaptureService.class));
            } else connect(this::requestCapture);
        });
        screen.feed.setOnClickListener(v -> {
            Runnable open = () -> startActivity(new Intent(this, ReaderActivity.class));
            if (CaptureService.running) open.run(); else connect(open);
        });
        screen.floating.setOnCheckedChangeListener((v, checked) -> {
            if (updatingOverlay) return;
            if (checked && !android.provider.Settings.canDrawOverlays(this)) {
                awaitingOverlay = true;
                try {
                    startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        android.net.Uri.parse("package:" + getPackageName())));
                } catch (android.content.ActivityNotFoundException e) {
                    awaitingOverlay = false; syncOverlay();
                    connectionStatus = "Open Android settings and allow GSM Remote to display over other apps.";
                }
            } else prefs.edit().putBoolean("floating", checked).apply();
        });
    }

    private void syncOverlay() {
        SharedPreferences prefs = HostConnection.settings(this);
        boolean allowed = android.provider.Settings.canDrawOverlays(this);
        boolean enabled = allowed && (awaitingOverlay || prefs.getBoolean("floating", false));
        if (awaitingOverlay && !allowed) connectionStatus = "Allow Display over other apps to use the floating feed.";
        awaitingOverlay = false;
        prefs.edit().putBoolean("floating", enabled).apply();
        updatingOverlay = true;
        screen.floating.setChecked(enabled);
        updatingOverlay = false;
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean("awaitingOverlay", awaitingOverlay);
    }

    private void updateControls(boolean active) {
        boolean pending = pairing != null || afterApproval != null || choosing;
        screen.share.setEnabled(!pending);
        screen.share.setAlpha(pending ? .55f : 1f);
        screen.share.setText(active ? "Stop sharing" : "Connect and share");
        screen.feed.setEnabled(!pending);
        for (EditText field : new EditText[]{screen.address, screen.port, screen.game}) field.setEnabled(!active && !pending);
        screen.portrait.setEnabled(!active && !pending);
        screen.state.setText(active ? "Sharing" : pending ? "Connecting" : "Ready to connect");
        String detail = connectionStatus != null ? connectionStatus : CaptureService.status;
        screen.detail.setVisibility(detail.isEmpty() ? android.view.View.GONE : android.view.View.VISIBLE);
        if (!detail.contentEquals(screen.detail.getText())) screen.detail.setText(detail);
    }

    private void connect(Runnable next) {
        if (pairing != null || !save()) return;
        Socket socket = new Socket();
        pairing = socket;
        connectionStatus = "Connecting... Approve this phone in GSM if prompted.";
        updateControls(false);
        new Thread(() -> {
            String error = null;
            try (Socket client = socket) {
                HostConnection.request(this, client, "pair", null);
            } catch (Exception e) {
                error = HostConnection.message(e);
            }
            String result = error;
            handler.post(() -> {
                if (pairing != socket) return;
                pairing = null;
                connectionStatus = result;
                if (result == null) afterApproval = next;
                continueIfVisible();
                updateControls(CaptureService.running);
            });
        }, "gsm-desktop-approval").start();
    }

    private void continueIfVisible() {
        if (resumed && afterApproval != null && !isFinishing()) {
            Runnable action = afterApproval;
            afterApproval = null;
            action.run();
        }
    }

    private void requestCapture() {
        choosing = true;
        SharedPreferences prefs = HostConnection.settings(this);
        java.util.ArrayList<String> needed = new java.util.ArrayList<>();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO);
        }
        if (android.os.Build.VERSION.SDK_INT >= 33 && !prefs.getBoolean("askedNotifications", false)
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS);
            prefs.edit().putBoolean("askedNotifications", true).apply();
        }
        if (needed.isEmpty()) chooseGame();
        else requestPermissions(needed.toArray(new String[0]), 1);
    }

    private boolean save() {
        String host = screen.address.getText().toString().trim();
        String title = screen.game.getText().toString().trim();
        int number;
        try { number = Integer.parseInt(screen.port.getText().toString()); }
        catch (NumberFormatException e) { number = 0; }
        if (host.isEmpty()) { screen.address.setError("Enter the desktop address"); return false; }
        if (number < 1 || number > 65535) { screen.port.setError("Enter a valid port"); return false; }
        if (title.isEmpty()) { screen.game.setError("Enter a game title"); return false; }
        HostConnection.settings(this).edit().putString("address", host).putInt("port", number)
                .putString("game", title).putBoolean("portrait", screen.portrait.isChecked()).apply();
        return true;
    }

    private void chooseGame() {
        startActivityForResult(getSystemService(MediaProjectionManager.class).createScreenCaptureIntent(), 2);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == 1 && results.length > 0
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) chooseGame();
        else {
            choosing = false;
            connectionStatus = "Allow audio capture to share game audio.";
        }
    }

    @Override public void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == 2) choosing = false;
        if (request == 2 && result == RESULT_OK && data != null)
            startForegroundService(new Intent(this, CaptureService.class).putExtra("consent", data));
    }

    @Override protected void onResume() { super.onResume(); resumed = true; syncOverlay(); continueIfVisible(); refresh.run(); }
    @Override protected void onPause() { resumed = false; handler.removeCallbacks(refresh); super.onPause(); }
    @Override protected void onDestroy() {
        Socket socket = pairing;
        pairing = null;
        if (socket != null) try { socket.close(); } catch (IOException ignored) {}
        super.onDestroy();
    }
}
