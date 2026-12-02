package org.gamesentenceminer.remote;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.media.projection.*;
import android.os.*;
import java.io.IOException;
import java.net.Socket;

public final class CaptureService extends Service {
    static volatile boolean running;
    static volatile String status = "";
    private static final String CHANNEL = "game-sharing";
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Socket socket = new Socket();
    private MediaProjection projection;
    private FloatingFeed floating;
    private final SharedPreferences.OnSharedPreferenceChangeListener preferenceChanged = (prefs, key) -> {
        if ("floating".equals(key) && floating != null) floating.sync();
    };

    @Override public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        if (floating != null) floating.reposition();
    }
    private volatile boolean stopped;
    private final MediaProjection.Callback revoked = new MediaProjection.Callback() {
        @Override public void onStop() { stopSelf(); }
    };

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || "stop".equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_NOT_STICKY;
        running = true;
        status = "Connecting to GSM…";
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Game sharing", NotificationManager.IMPORTANCE_LOW));
        int immutable = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent reader = PendingIntent.getActivity(this, 0, new Intent(this, ReaderActivity.class), immutable);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, CaptureService.class).setAction("stop"), immutable);
        Notification notification = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.presence_video_online).setContentTitle("GSM Remote")
                .setContentText("Game sharing · Open text feed").setContentIntent(reader).setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "Stop sharing", stop).build()).build();
        try {
            startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            Intent consent = intent.getParcelableExtra("consent");
            projection = getSystemService(MediaProjectionManager.class).getMediaProjection(Activity.RESULT_OK, consent);
            projection.registerCallback(revoked, main);
            floating = new FloatingFeed(this);
            HostConnection.settings(this).registerOnSharedPreferenceChangeListener(preferenceChanged);
            floating.sync();
            MediaProjection capture = projection;
            new Thread(() -> stream(capture), "gsm-remote-capture").start();
        } catch (Exception e) { finishWithError(e); }
        return START_NOT_STICKY;
    }

    private void stream(MediaProjection capture) {
        try {
            boolean live = "flv".equals(HostConnection.request(this, socket, "stream", null).optString("format"));
            if (stopped) return;
            try (GameEncoder encoder = new GameEncoder()) {
                encoder.start(this, capture, socket.getOutputStream(), live);
                main.post(() -> { if (!stopped) status = "Sharing game with GSM"; });
                encoder.encode(() -> stopped);
            }
        } catch (Exception e) {
            main.post(() -> { if (!stopped) finishWithError(e); });
        }
    }

    private void finishWithError(Exception e) {
        status = HostConnection.message(e);
        android.util.Log.w("GSM Remote", "Game sharing ended", e);
        stopSelf();
    }

    @Override public void onDestroy() {
        stopped = true;
        HostConnection.settings(this).unregisterOnSharedPreferenceChangeListener(preferenceChanged);
        if (floating != null) floating.remove();
        try { socket.close(); } catch (IOException ignored) {}
        if (projection != null) {
            projection.unregisterCallback(revoked);
            projection.stop();
        }
        running = false;
        if (status.equals("Sharing game with GSM") || status.equals("Connecting to GSM…")) status = "Sharing stopped";
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
