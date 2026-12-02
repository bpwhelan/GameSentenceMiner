package org.gamesentenceminer.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.*;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;

/** The saved rectangle is relative to the full-screen GameNative window in either orientation. */
final class DialogueRegion extends View {
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF area = new RectF(), original = new RectF(), box = new RectF();
    private float downX, downY;
    private int horizontal, vertical;
    private boolean redraw, moving, dragging, forceDraw;

    DialogueRegion(Context context, int[] crop) {
        super(context);
        area.set(crop[0] / 100f, crop[1] / 100f, (crop[0] + crop[2]) / 100f, (crop[1] + crop[3]) / 100f);
        setContentDescription("Dialogue area. Drag around the dialogue or drag the corner handles.");
    }

    static int[] read(SharedPreferences prefs, String game) {
        String[] fields = prefs.getString("crop." + game, "0 58 100 42").trim().split("[,\\s]+");
        if (fields.length == 4) {
            try {
                int[] c = new int[4];
                for (int i = 0; i < 4; i++) c[i] = Integer.parseInt(fields[i]);
                if (c[0] >= 0 && c[1] >= 0 && c[2] > 0 && c[3] > 0 && (long) c[0] + c[2] <= 100
                    && (long) c[1] + c[3] <= 100)
                    return c;
            } catch (NumberFormatException ignored) {
            }
        }
        return new int[] {0, 58, 100, 42};
    }
    static String encode(int[] crop) {
        return crop[0] + " " + crop[1] + " " + crop[2] + " " + crop[3];
    }
    int[] crop() {
        int left = Math.min(99, Math.round(area.left * 100)), top = Math.min(99, Math.round(area.top * 100));
        return new int[] {left, top, Math.max(1, Math.round(area.right * 100) - left),
            Math.max(1, Math.round(area.bottom * 100) - top)};
    }
    void redraw() {
        forceDraw = true;
        announceForAccessibility("Drag to draw a new dialogue area");
    }
    boolean toolbarAtBottom() {
        return area.centerY() < .5f;
    }
    @Override
    protected void onDraw(Canvas canvas) {
        float w = getWidth(), h = getHeight();
        box.set(area.left * w, area.top * h, area.right * w, area.bottom * h);
        canvas.save();
        canvas.clipOutRect(box);
        canvas.drawColor(0x90081016);
        canvas.restore();
        paint.setColor(Ui.ACCENT);
        paint.setStyle(Paint.Style.STROKE);
        paint.setStrokeWidth(Ui.dp(getContext(), 2));
        canvas.drawRect(box, paint);
        paint.setStyle(Paint.Style.FILL);
        float radius = Ui.dp(getContext(), 5);
        canvas.drawCircle(box.left, box.top, radius, paint);
        canvas.drawCircle(box.right, box.top, radius, paint);
        canvas.drawCircle(box.left, box.bottom, radius, paint);
        canvas.drawCircle(box.right, box.bottom, radius, paint);
    }
    private static float clamp(float x, float low, float high) {
        return Math.max(low, Math.min(x, high));
    }
    @Override
    public boolean onTouchEvent(MotionEvent e) {
        float x = clamp(e.getX() / getWidth(), 0, 1), y = clamp(e.getY() / getHeight(), 0, 1);
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = x;
                downY = y;
                original.set(area);
                dragging = false;
                float handle = Ui.dp(getContext(), 22);
                boolean nearX = x >= area.left - handle / getWidth() && x <= area.right + handle / getWidth();
                boolean nearY = y >= area.top - handle / getHeight() && y <= area.bottom + handle / getHeight();
                horizontal = nearY && Math.abs(x - area.left) * getWidth() < handle ? -1
                    : nearY && Math.abs(x - area.right) * getWidth() < handle       ? 1
                                                                                    : 0;
                vertical = nearX && Math.abs(y - area.top) * getHeight() < handle ? -1
                    : nearX && Math.abs(y - area.bottom) * getHeight() < handle   ? 1
                                                                                  : 0;
                moving = horizontal == 0 && vertical == 0 && area.contains(x, y);
                redraw = forceDraw || (!moving && horizontal == 0 && vertical == 0);
                return true;
            case MotionEvent.ACTION_MOVE:
            case MotionEvent.ACTION_UP:
                if (!dragging
                    && Math.hypot((x - downX) * getWidth(), (y - downY) * getHeight())
                        < ViewConfiguration.get(getContext()).getScaledTouchSlop())
                    return true;
                dragging = true;
                if (redraw) {
                    float left = Math.min(.99f, Math.min(downX, x)), top = Math.min(.99f, Math.min(downY, y));
                    area.set(left, top, Math.max(left + .01f, Math.max(downX, x)),
                        Math.max(top + .01f, Math.max(downY, y)));
                } else if (moving) {
                    area.set(original);
                    area.offset(clamp(x - downX, -original.left, 1 - original.right),
                        clamp(y - downY, -original.top, 1 - original.bottom));
                } else {
                    if (horizontal < 0)
                        area.left = clamp(x, 0, original.right - .01f);
                    if (horizontal > 0)
                        area.right = clamp(x, original.left + .01f, 1);
                    if (vertical < 0)
                        area.top = clamp(y, 0, original.bottom - .01f);
                    if (vertical > 0)
                        area.bottom = clamp(y, original.top + .01f, 1);
                }
                invalidate();
                if (e.getActionMasked() == MotionEvent.ACTION_UP) {
                    forceDraw = false;
                    performClick();
                }
                return true;
            case MotionEvent.ACTION_CANCEL:
                area.set(original);
                invalidate();
                return true;
            default:
                return false;
        }
    }
    @Override
    public boolean performClick() {
        super.performClick();
        return true;
    }
}
