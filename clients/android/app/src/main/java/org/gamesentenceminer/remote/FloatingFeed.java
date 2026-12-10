package org.gamesentenceminer.remote;

import android.content.Context;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.provider.Settings;
import android.view.*;
import android.widget.ImageButton;

/** A small movable button and a separate, bounded reader window. Touches outside go to the game. */
final class FloatingFeed {
    private final Context context;
    private final WindowManager windows;
    private final WindowManager.LayoutParams buttonPosition;
    private ImageButton button;
    private volatile FeedView panel;
    private int startX, startY;
    private float downX, downY;
    private boolean dragged, dockRight;
    private float verticalPosition;

    FloatingFeed(Context context) {
        this(context, null);
    }
    private final String localGame;
    FloatingFeed(Context context, String localGame) {
        this.context = context;
        this.localGame = localGame;
        windows = context.getSystemService(WindowManager.class);
        buttonPosition = layout(Ui.dp(context, 34), Ui.dp(context, 48));
        buttonPosition.layoutInDisplayCutoutMode =
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        if (android.os.Build.VERSION.SDK_INT >= 30)
            buttonPosition.setFitInsetsTypes(0);
        android.content.SharedPreferences prefs = HostConnection.settings(context);
        Point size = displaySize();
        dockRight = prefs.getBoolean("floatRight", prefs.getInt("floatX", 0) > size.x / 2);
        verticalPosition = prefs.getFloat("floatVertical",
            (float) prefs.getInt("floatY", Ui.dp(context, 88)) / Math.max(1, size.y - buttonPosition.height));
        verticalPosition = Math.max(0, Math.min(1, verticalPosition));
    }
    private WindowManager.LayoutParams layout(int width, int height) {
        WindowManager.LayoutParams lp =
            new WindowManager.LayoutParams(width, height, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.LEFT;
        return lp;
    }
    private Point bounds() {
        Point size = new Point();
        windows.getDefaultDisplay().getSize(size);
        return size;
    }
    private Point displaySize() {
        Point size = new Point();
        windows.getDefaultDisplay().getRealSize(size);
        return size;
    }
    private void dock(ImageButton view) {
        Point size = displaySize();
        buttonPosition.gravity = Gravity.TOP | (dockRight ? Gravity.RIGHT : Gravity.LEFT);
        buttonPosition.x = 0;
        buttonPosition.y = Math.round(verticalPosition * Math.max(0, size.y - buttonPosition.height));
        float r = Ui.dp(context, 14);
        android.graphics.drawable.GradientDrawable surface = Ui.surface(context, 0xbe303337, 0, 0);
        surface.setCornerRadii(
            dockRight ? new float[] {r, r, 0, 0, 0, 0, r, r} : new float[] {0, 0, r, r, r, r, 0, 0});
        view.setBackground(surface);
        view.setAlpha(.73f);
    }
    boolean isPanelOpen() {
        return panel != null;
    }
    void sync() {
        String preference = localGame == null ? "floating" : "liteFloating";
        if (!HostConnection.settings(context).getBoolean(preference, localGame != null)
            || !Settings.canDrawOverlays(context)) {
            remove();
            return;
        }
        if (button != null)
            return;
        ImageButton control = new ImageButton(context);
        control.setContentDescription("Open floating text feed");
        control.setImageResource(R.drawable.ic_feed);
        control.setImageTintList(android.content.res.ColorStateList.valueOf(0xffe8eaec));
        control.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
        control.setPadding(Ui.dp(context, 7), Ui.dp(context, 11), Ui.dp(context, 7), Ui.dp(context, 11));
        dock(control);
        control.setOnClickListener(v -> {
            if (panel == null)
                open();
            else
                collapse();
        });
        control.setOnTouchListener((v, event) -> {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downX = event.getRawX();
                    downY = event.getRawY();
                    startX = dockRight ? displaySize().x - buttonPosition.width : 0;
                    startY = buttonPosition.y;
                    dragged = false;
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = event.getRawX() - downX, dy = event.getRawY() - downY;
                    if (!dragged && Math.hypot(dx, dy) > ViewConfiguration.get(context).getScaledTouchSlop())
                        dragged = true;
                    if (dragged) {
                        Point size = displaySize();
                        buttonPosition.gravity = Gravity.TOP | Gravity.LEFT;
                        buttonPosition.x =
                            Math.max(0, Math.min(startX + Math.round(dx), size.x - buttonPosition.width));
                        buttonPosition.y =
                            Math.max(0, Math.min(startY + Math.round(dy), size.y - buttonPosition.height));
                        control.setAlpha(.92f);
                        windows.updateViewLayout(control, buttonPosition);
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                    if (!dragged)
                        v.performClick();
                    else {
                        Point size = displaySize();
                        dockRight = event.getRawX() >= size.x / 2f;
                        verticalPosition =
                            (float) buttonPosition.y / Math.max(1, size.y - buttonPosition.height);
                        HostConnection.settings(context)
                            .edit()
                            .putBoolean("floatRight", dockRight)
                            .putFloat("floatVertical", verticalPosition)
                            .apply();
                        reposition();
                    }
                    return true;
                case MotionEvent.ACTION_CANCEL:
                    reposition();
                    return true;
                default:
                    return true;
            }
        });
        try {
            windows.addView(control, buttonPosition);
            button = control;
        } catch (WindowManager.BadTokenException | SecurityException denied) {
            disable();
        }
    }
    private WindowManager.LayoutParams panelPosition() {
        Point size = bounds();
        int gap = Ui.dp(context, 8);
        int w = Math.min(size.x - 2 * gap, Ui.dp(context, 430));
        int h = Math.min(size.y - 2 * gap, Ui.dp(context, 420));
        WindowManager.LayoutParams lp = layout(w, h);
        lp.x = dockRight ? size.x - w - gap : gap;
        lp.y = Math.max(gap, Math.min(buttonPosition.y + buttonPosition.height + gap, size.y - h - gap));
        return lp;
    }
    void reposition() {
        if (button == null)
            return;
        dock(button);
        windows.updateViewLayout(button, buttonPosition);
        if (panel != null)
            windows.updateViewLayout(panel, panelPosition());
    }
    private void open() {
        if (!Settings.canDrawOverlays(context)) {
            disable();
            return;
        }
        panel = new FeedView(context, true, this::collapse, localGame);
        try {
            windows.addView(panel, panelPosition());
            panel.setReading(true);
            button.setVisibility(View.INVISIBLE);
        } catch (WindowManager.BadTokenException | SecurityException denied) {
            disable();
        }
    }
    private void collapse() {
        if (panel != null) {
            if (panel.isAttachedToWindow())
                windows.removeViewImmediate(panel);
            panel.release();
            panel = null;
        }
        if (button != null)
            button.setVisibility(View.VISIBLE);
    }
    private void disable() {
        remove();
        HostConnection.settings(context)
            .edit()
            .putBoolean(localGame == null ? "floating" : "liteFloating", false)
            .apply();
    }
    void remove() {
        collapse();
        if (button != null && button.isAttachedToWindow())
            windows.removeViewImmediate(button);
        button = null;
    }
}
