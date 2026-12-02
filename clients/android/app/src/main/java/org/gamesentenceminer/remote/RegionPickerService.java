package org.gamesentenceminer.remote;

import android.app.Service;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;

/** A temporary drawing surface over the game. Only the small launcher receives touches until Draw is tapped. */
public final class RegionPickerService extends Service {
    static volatile boolean editing;
    private final Handler main = new Handler(Looper.getMainLooper());
    private WindowManager windows;
    private View attached;
    private String game;
    private final Runnable timeout = this::stopSelf;

    @Override
    public int onStartCommand(Intent intent, int flags, int id) {
        if (intent == null || !Settings.canDrawOverlays(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        game = intent.getStringExtra("game");
        if (game == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        windows = getSystemService(WindowManager.class);
        editing = true;
        LinearLayout chip = bar();
        button(chip, "Draw area", this::edit);
        button(chip, "Cancel", this::stopSelf);
        WindowManager.LayoutParams lp = params(-2, -2, WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE);
        lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        lp.y = Ui.dp(this, 8);
        attach(chip, lp);
        return START_NOT_STICKY;
    }
    private WindowManager.LayoutParams params(int w, int h, int flags) {
        return new WindowManager.LayoutParams(
            w, h, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, flags, PixelFormat.TRANSLUCENT);
    }
    private void attach(View view, WindowManager.LayoutParams lp) {
        detach();
        try {
            windows.addView(view, lp);
            attached = view;
            main.removeCallbacks(timeout);
            main.postDelayed(timeout, 180000);
        } catch (SecurityException | WindowManager.BadTokenException e) {
            stopSelf();
        }
    }
    private void detach() {
        if (attached != null && attached.isAttachedToWindow())
            windows.removeViewImmediate(attached);
        attached = null;
    }
    private LinearLayout bar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setBackground(Ui.surface(this, Ui.CARD, 14, Ui.EDGE));
        return bar;
    }
    private void button(LinearLayout bar, String text, Runnable action) {
        Button btn = new Button(this);
        btn.setText(text);
        btn.setAllCaps(false);
        btn.setTextSize(14);
        btn.setTextColor(Ui.ACCENT);
        btn.setMinWidth(0);
        btn.setMinimumWidth(0);
        btn.setMinHeight(Ui.dp(this, 44));
        btn.setBackground(Ui.button(this, Ui.CARD, 14, 0));
        btn.setOnClickListener(v -> action.run());
        bar.addView(btn);
    }
    private void edit() {
        FrameLayout root = new FrameLayout(this);
        DialogueRegion region =
            new DialogueRegion(this, DialogueRegion.read(HostConnection.settings(this), game));
        root.addView(region, new FrameLayout.LayoutParams(-1, -1));
        LinearLayout controls = bar();
        button(controls, "Cancel", this::stopSelf);
        button(controls, "Redraw", () -> {
            region.redraw();
            Toast.makeText(this, "Drag around the dialogue.", Toast.LENGTH_SHORT).show();
        });
        button(controls, "Save area", () -> {
            HostConnection.settings(this)
                .edit()
                .putString("crop." + game, DialogueRegion.encode(region.crop()))
                .apply();
            Toast.makeText(this, "Dialogue area saved", Toast.LENGTH_SHORT).show();
            stopSelf();
        });
        FrameLayout.LayoutParams toolbar = new FrameLayout.LayoutParams(-2, -2);
        int gap = Ui.dp(this, 10);
        toolbar.setMargins(gap, gap, gap, gap);
        toolbar.gravity = Gravity.CENTER_HORIZONTAL | (region.toolbarAtBottom() ? Gravity.BOTTOM : Gravity.TOP);
        root.addView(controls, toolbar);
        region.setOnClickListener(v -> {
            toolbar.gravity =
                Gravity.CENTER_HORIZONTAL | (region.toolbarAtBottom() ? Gravity.BOTTOM : Gravity.TOP);
            controls.setLayoutParams(toolbar);
            main.removeCallbacks(timeout);
            main.postDelayed(timeout, 180000);
        });
        root.setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        // Use the same physical display rectangle when the in-game navigation bars are transient.
        WindowManager.LayoutParams lp = params(-1, -1,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS);
        lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        if (Build.VERSION.SDK_INT >= 30)
            lp.setFitInsetsTypes(0);
        attach(root, lp);
    }
    @Override
    public void onDestroy() {
        main.removeCallbacks(timeout);
        detach();
        editing = false;
        super.onDestroy();
    }
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
