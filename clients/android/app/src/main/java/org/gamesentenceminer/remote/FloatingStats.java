package org.gamesentenceminer.remote;

import android.content.Context;
import android.graphics.PixelFormat;
import android.provider.Settings;
import android.view.*;
import android.widget.TextView;

/** Read-only session totals, small enough to sit above a visual novel's dialogue. */
final class FloatingStats {
    private final Context context;
    private final WindowManager windows;
    private TextView label;
    private String text = "— CPH  ·  0 chars";

    FloatingStats(Context context) {
        this.context = context;
        windows = context.getSystemService(WindowManager.class);
    }
    void sync() {
        if (!Settings.canDrawOverlays(context)
            || !HostConnection.settings(context).getBoolean("liteStats", false)) {
            remove();
            return;
        }
        if (label != null)
            return;
        TextView view = Ui.text(context, text, 9, Ui.INK, true);
        view.setIncludeFontPadding(false);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        view.setPadding(Ui.dp(context, 4), Ui.dp(context, 2), Ui.dp(context, 4), Ui.dp(context, 2));
        view.setBackground(Ui.surface(context, 0xdf10171d, 4, 0));
        WindowManager.LayoutParams lp =
            new WindowManager.LayoutParams(-2, -2, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.END;
        lp.x = Ui.dp(context, 6);
        lp.y = Ui.dp(context, 4);
        // Android 12+ uses the window alpha (including over transparent pixels) for touch pass-through.
        lp.alpha = .72f;
        if (android.os.Build.VERSION.SDK_INT >= 31)
            lp.alpha = Math.min(lp.alpha,
                context.getSystemService(android.hardware.input.InputManager.class)
                    .getMaximumObscuringOpacityForTouch());
        try {
            windows.addView(view, lp);
            label = view;
        } catch (SecurityException | WindowManager.BadTokenException denied) {
            remove();
        }
    }
    void update(String value) {
        text = value;
        if (label != null && !value.contentEquals(label.getText()))
            label.setText(value);
    }
    void remove() {
        if (label != null && label.isAttachedToWindow())
            windows.removeViewImmediate(label);
        label = null;
    }
}
