package org.gamesentenceminer.remote;

import android.view.*;
import android.widget.*;

/** GameNative's reading session, in-game controls and optional setup. */
final class OfflineScreen {
    final TextView title, summary, state, feedback, source, area, setupDetail;
    final Button capture, saved;
    final Switch reader, stats;
    final LinearLayout setup, settings;
    final TextView changeProfile, chooseSource, drawRegion, link, sync, folder, assets, disclose;
    private final OfflineActivity app;
    private LinearLayout cardColumn;
    OfflineScreen(OfflineActivity app) {
        this.app = app;
        ScrollView scroll = new ScrollView(app);
        scroll.setFitsSystemWindows(true);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Ui.PAGE);
        LinearLayout page = column();
        page.setPadding(dp(18), dp(8), dp(18), dp(24));
        scroll.addView(page);
        app.setContentView(scroll);
        LinearLayout nav = new LinearLayout(app);
        nav.setGravity(Gravity.CENTER_VERTICAL);
        TextView back = Ui.text(app, "‹", 32, Ui.ACCENT, false);
        back.setContentDescription("Back to GSM Remote");
        back.setGravity(Gravity.CENTER);
        back.setBackground(Ui.button(app, Ui.PAGE, 12, 0));
        back.setOnClickListener(v -> app.finish());
        nav.addView(back, dp(44), dp(48));
        TextView heading = Ui.text(app, "GameNative", 25, Ui.INK, true);
        heading.setAccessibilityHeading(true);
        nav.addView(heading);
        add(page, nav, 0);

        LinearLayout secondary = page;
        cardColumn = page;
        if (app.getResources().getConfiguration().screenWidthDp >= 600) {
            LinearLayout columns = new LinearLayout(app);
            columns.setBaselineAligned(false);
            add(page, columns, 0);
            cardColumn = column();
            secondary = column();
            columns.addView(cardColumn, new LinearLayout.LayoutParams(0, -2, 1));
            LinearLayout.LayoutParams rightColumn = new LinearLayout.LayoutParams(0, -2, 1);
            rightColumn.leftMargin = dp(12);
            columns.addView(secondary, rightColumn);
        }
        LinearLayout hero = card(0xff21312f);
        state = Ui.text(app, "", 13, Ui.ACCENT, true);
        hero.addView(state);
        title = Ui.text(app, "", 24, Ui.INK, true);
        title.setAccessibilityHeading(true);
        add(hero, title, 4);
        summary = Ui.text(app, "", 14, Ui.MUTED, false);
        add(hero, summary, 4);
        LinearLayout actions = new LinearLayout(app);
        add(hero, actions, 12);
        capture = action("Start reader", true);
        saved = action("Saved dialogue", false);
        actions.addView(capture, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams right = new LinearLayout.LayoutParams(0, -2, 1);
        right.leftMargin = dp(8);
        actions.addView(saved, right);
        feedback = Ui.text(app, "", 14, Ui.INK, false);
        feedback.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        add(hero, feedback, 7);
        feedback.setVisibility(View.GONE);

        LinearLayout overlays = section("In-game display");
        reader = toggle(overlays, "Floating reader button");
        stats = toggle(overlays, "Tiny reading stats");
        cardColumn = secondary;
        LinearLayout method = section("Dialogue capture");
        source = Ui.text(app, "", 14, Ui.MUTED, false);
        method.addView(source);
        chooseSource = row(method, "Choose capture source");
        drawRegion = row(method, "Draw OCR dialogue area");
        area = Ui.text(app, "", 13, Ui.MUTED, false);
        method.addView(area);
        LinearLayout desktop = section("Desktop sync");
        sync = row(desktop, "Sync saved dialogue");
        link = row(desktop, "Link desktop game");
        settings = section("Game setup");
        disclose = row(settings, "Show setup");
        setup = column();
        settings.addView(setup);
        setupDetail = Ui.text(app, "", 14, Ui.MUTED, false);
        setup.addView(setupDetail);
        folder = row(setup, "Choose GSM-Lite folder");
        changeProfile = row(setup, "Switch game profile");
        assets = row(setup, "Install dictionary and OCR models");
    }
    void expand(boolean open) {
        setup.setVisibility(open ? View.VISIBLE : View.GONE);
        disclose.setText(open ? "Hide setup  ▴" : "Show setup  ▾");
    }
    private int dp(int v) {
        return Ui.dp(app, v);
    }
    private LinearLayout column() {
        LinearLayout box = new LinearLayout(app);
        box.setOrientation(LinearLayout.VERTICAL);
        return box;
    }
    private void add(LinearLayout box, View view, int gap) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(gap);
        box.addView(view, lp);
    }
    private LinearLayout card(int fill) {
        LinearLayout box = column();
        box.setPadding(dp(15), dp(13), dp(15), dp(13));
        box.setBackground(Ui.surface(app, fill, 16, Ui.EDGE));
        add(cardColumn, box, 10);
        return box;
    }
    private LinearLayout section(String name) {
        LinearLayout box = card(Ui.CARD);
        TextView h = Ui.text(app, name, 18, Ui.INK, true);
        h.setAccessibilityHeading(true);
        box.addView(h);
        return box;
    }
    private Button action(String name, boolean primary) {
        Button b = new Button(app);
        b.setText(name);
        b.setAllCaps(false);
        b.setTextSize(15);
        b.setPadding(dp(4), 0, dp(4), 0);
        b.setMinHeight(dp(48));
        b.setStateListAnimator(null);
        b.setTextColor(primary ? Ui.ON_ACCENT : Ui.INK);
        b.setBackground(Ui.button(app, primary ? Ui.ACCENT : Ui.CARD, 10, primary ? 0 : Ui.EDGE));
        return b;
    }
    private Switch toggle(LinearLayout box, String label) {
        Switch s = new Switch(app);
        s.setText(label);
        s.setTextSize(16);
        s.setTextColor(Ui.INK);
        s.setMinHeight(dp(48));
        box.addView(s);
        return s;
    }
    private TextView row(LinearLayout box, String label) {
        TextView t = Ui.text(app, label, 16, Ui.ACCENT, false);
        t.setMinHeight(dp(46));
        t.setGravity(Gravity.CENTER_VERTICAL);
        t.setBackground(Ui.button(app, Ui.CARD, 8, 0));
        t.setFocusable(true);
        box.addView(t);
        return t;
    }
}
