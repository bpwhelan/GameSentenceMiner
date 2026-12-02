package org.gamesentenceminer.remote;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.widget.TextView;

final class Ui {
    static final int PAGE = 0xff11171e, CARD = 0xff1b242e, EDGE = 0xff394753,
            INK = 0xffeff4f7, MUTED = 0xffafbec8, ACCENT = 0xff82dfcc, ON_ACCENT = 0xff102d28;
    static int dp(Context c, float value) { return Math.round(c.getResources().getDisplayMetrics().density * value); }
    static GradientDrawable surface(Context c, int fill, int radius, int border) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(c, radius));
        if (border != 0) shape.setStroke(dp(c, 1), border);
        return shape;
    }
    static RippleDrawable button(Context c, int fill, int radius, int border) {
        return new RippleDrawable(ColorStateList.valueOf(0x337bbdac), surface(c, fill, radius, border), null);
    }
    static TextView text(Context c, String label, int size, int color, boolean bold) {
        TextView view = new TextView(c);
        view.setText(label);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return view;
    }
}
