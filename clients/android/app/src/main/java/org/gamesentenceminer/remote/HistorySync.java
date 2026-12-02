package org.gamesentenceminer.remote;

import android.app.job.*;
import android.content.*;
import java.net.Socket;
import org.json.*;

public final class HistorySync extends JobService {
    private static final int ID = 721;
    private final java.util.concurrent
        .ConcurrentHashMap<Integer, java.util.concurrent.atomic.AtomicBoolean> jobsRunning =
        new java.util.concurrent.ConcurrentHashMap<>();
    static JSONObject call(Context context, String action, JSONObject fields) throws Exception {
        try (Socket socket = new Socket()) {
            JSONObject response = HostConnection.readerRequest(context, socket, action, fields);
            JSONObject widget = response.optJSONObject("liveStats");
            if ("historyGames".equals(action) && widget != null)
                HostConnection.settings(context).edit().putString("liteWidgetSettings",widget.toString()).apply();
            return response;
        }
    }
    static synchronized int ingest(Context context) throws Exception {
        int n = new GameFolder(context).ingest(LocalHistory.get(context));
        if (n > 0)
            schedule(context);
        return n;
    }
    static void schedule(Context context) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        // The periodic job also picks up a final event committed while an immediate job was finishing.
        if (jobs.getPendingJob(ID + 1) == null)
            jobs.schedule(new JobInfo.Builder(ID + 1, new ComponentName(context, HistorySync.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .setPeriodic(60 * 60 * 1000L)
                    .build());
        if (jobs.getPendingJob(ID) == null)
            jobs.schedule(new JobInfo.Builder(ID, new ComponentName(context, HistorySync.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .setBackoffCriteria(30000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                    .build());
    }
    static void flush(Context context, java.util.function.BooleanSupplier cancelled) throws Exception {
        LocalHistory db = LocalHistory.get(context);
        if (cancelled.getAsBoolean() || !db.hasMappedPending()) return;
        String library = call(context, "historyGames", new JSONObject()).getString("library");
        while (!cancelled.getAsBoolean()) {
            JSONObject batch = db.batch(library);
            if (batch == null)
                return;
            db.acknowledge(batch, call(context, "historyUpload", new JSONObject().put("batch", batch)));
        }
    }
    public boolean onStartJob(JobParameters p) {
        java.util.concurrent.atomic.AtomicBoolean stopped = new java.util.concurrent.atomic.AtomicBoolean();
        jobsRunning.put(p.getJobId(), stopped);
        new Thread(() -> {
            boolean retry = false;
            try {
                if (HostConnection.settings(this).contains("liteFolder")) ingest(this);
            } catch (Exception unavailable) {
                retry = true;
            }
            try {
                flush(this, stopped::get);
            } catch (Exception e) {
                retry = true;
            }
            if (jobsRunning.remove(p.getJobId(), stopped) && !stopped.get())
                jobFinished(p, retry);
        }, "gsm-history-sync").start();
        return true;
    }
    public boolean onStopJob(JobParameters p) {
        java.util.concurrent.atomic.AtomicBoolean token = jobsRunning.remove(p.getJobId());
        if (token != null)
            token.set(true);
        return true;
    }
}
