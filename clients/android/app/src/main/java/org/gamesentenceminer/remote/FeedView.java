package org.gamesentenceminer.remote;

import android.annotation.SuppressLint;
import android.content.Context;
import android.graphics.Color;
import android.net.Uri;
import android.webkit.*;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.Socket;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Only packaged reader assets can load in this view. Host traffic uses the paired socket. */
@SuppressLint("SetJavaScriptEnabled")
final class FeedView extends WebView {
    private static final String ORIGIN = "https://reader.gsm.invalid";
    private final ExecutorService requests = Executors.newFixedThreadPool(3);
    private final Set<Socket> connections = ConcurrentHashMap.newKeySet();
    private final Runnable close;
    private volatile boolean released;
    private boolean reading, ready;
    private final String localGame;

    FeedView(Context context, boolean floating, Runnable close) {
        this(context, floating, close, null);
    }
    FeedView(Context context, boolean floating, Runnable close, String localGame) {
        super(context);
        this.localGame = localGame;
        this.close = close;
        setBackgroundColor(floating ? Color.TRANSPARENT : Ui.PAGE);
        getSettings().setJavaScriptEnabled(true);
        getSettings().setAllowFileAccess(false);
        getSettings().setAllowContentAccess(false);
        getSettings().setBlockNetworkLoads(true);
        setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) { return true; }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String path = uri.getPath();
                if (ORIGIN.equals(uri.getScheme() + "://" + uri.getAuthority()) && path != null
                        && path.matches("/[a-zA-Z0-9_./-]+") && !path.contains("..")) {
                    String type = path.endsWith(".html") ? "text/html" : path.endsWith(".js") ? "text/javascript" : "text/css";
                    try { return new WebResourceResponse(type, "UTF-8", context.getAssets().open("reader" + path)); }
                    catch (IOException ignored) {}
                }
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Missing", java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (released) return;
                ready = true;
                android.content.SharedPreferences prefs = HostConnection.settings(context);
                String game = localGame == null ? prefs.getString("game", "Android") :
                        localGame.equals(prefs.getString("liteGame", "")) ? prefs.getString("liteTitle",localGame) : localGame;
                evaluateJavascript("window.readerStart(" + JSONObject.quote(game) + "," + floating + "," + (localGame != null) + ")", null);
                setReading(reading);
            }
        });
        addJavascriptInterface(new Bridge(), "Gsm");
        loadUrl(ORIGIN + "/index.html");
    }

    final class Bridge {
        @JavascriptInterface public void close() { post(() -> { if (!released) close.run(); }); }
        @JavascriptInterface public void request(int id, String action, String payload) {
            if (released || !(action.equals("feed") || action.equals("dictionary") || action.equals("mine"))) return;
            try {
                requests.execute(() -> {
                    String value = "null", error = "null";
                    Socket socket = new Socket();
                    connections.add(socket);
                    try (Socket client = socket) {
                        if (released) return;
                        if (localGame == null) value = HostConnection.readerRequest(getContext(), client, action, new JSONObject(payload)).toString();
                        else if (action.equals("feed")) value = LocalHistory.get(getContext()).feed(localGame).toString();
                        else if (action.equals("dictionary")) value = OfflineAssets.lookup(getContext(), new JSONObject(payload).getJSONArray("candidates")).toString();
                        else throw new IOException("Mining requires a desktop connection.");
                    } catch (Exception e) { error = JSONObject.quote(HostConnection.message(e)); }
                    finally { connections.remove(socket); }
                    String callback = "window.readerReply(" + id + "," + value + "," + error + ")";
                    post(() -> { if (!released) evaluateJavascript(callback, null); });
                });
            } catch (java.util.concurrent.RejectedExecutionException ignored) { /* Reader closed. */ }
        }
    }

    void setReading(boolean active) {
        reading = active;
        if (ready && !released) evaluateJavascript("window.readerVisible(" + active + ")", null);
    }
    void back() { if (ready) evaluateJavascript("window.readerBack()", null); else close.run(); }
    void release() {
        released = true;
        requests.shutdownNow();
        for (Socket socket : connections) try { socket.close(); } catch (IOException ignored) {}
        removeJavascriptInterface("Gsm");
        android.view.ViewParent parent = getParent();
        if (parent instanceof android.view.ViewGroup) ((android.view.ViewGroup) parent).removeView(this);
        destroy();
    }
}
