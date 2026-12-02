package org.gamesentenceminer.remote;

import android.content.SharedPreferences;
import android.graphics.Typeface;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.*;

/** Connection settings and reading controls on the Android home screen. */
final class ConnectionScreen {
    final EditText address, port, game;
    final Switch portrait, floating;
    final Button share, feed, offline;
    final TextView state, detail;
    private final MainActivity app;
    private final LinearLayout page;

    ConnectionScreen(MainActivity app, SharedPreferences saved) {
        this.app = app;
        ScrollView scroll = new ScrollView(app);
        scroll.setFitsSystemWindows(true);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Ui.PAGE);
        page = column();
        page.setFocusableInTouchMode(true);
        pad(page, 20, 16);
        scroll.addView(page);
        app.setContentView(scroll);

        LinearLayout brand = new LinearLayout(app);
        brand.setGravity(Gravity.CENTER_VERTICAL);
        ImageView logo = new ImageView(app);
        logo.setImageResource(R.drawable.gsm);
        brand.addView(logo, dp(46), dp(46));
        LinearLayout names = column(); names.setPadding(dp(12), 0, 0, 0);
        names.addView(Ui.text(app, "GameSentenceMiner", 13, Ui.MUTED, true));
        names.addView(Ui.text(app, "GSM Remote", 28, Ui.INK, true));
        brand.addView(names, new LinearLayout.LayoutParams(0, -2, 1));
        add(page, brand, 0);

        LinearLayout local = card("GameNative");
        offline = action("Offline games", false);
        add(local, offline, 8);

        LinearLayout connection = card("Desktop connection");
        state = Ui.text(app, "", 14, Ui.ACCENT, true);
        add(connection, state, 4);
        LinearLayout network = new LinearLayout(app);
        network.setBaselineAligned(false);
        add(connection, network, 12);
        LinearLayout hostBox = column(), portBox = column();
        network.addView(hostBox, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams right = new LinearLayout.LayoutParams(dp(82), -2);
        right.leftMargin = dp(10);
        network.addView(portBox, right);
        address = field(hostBox, "Address", saved.getString("address", ""), "192.168.1.10",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        port = field(portBox, "Port", Integer.toString(saved.getInt("port", 7279)), "7279", InputType.TYPE_CLASS_NUMBER);
        LinearLayout title = column(); add(connection, title, 12);
        game = field(title, "Game title", saved.getString("game", "Android"), "Game title", InputType.TYPE_CLASS_TEXT);
        portrait = toggle("Portrait game", saved.getBoolean("portrait", false));
        add(connection, portrait, 2);
        share = action("Connect and share", true); add(connection, share, 4);
        detail = Ui.text(app, "", 14, Ui.MUTED, false);
        detail.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        add(connection, detail, 8);

        LinearLayout reader = card("Text feed");
        feed = action("Open text feed", false); add(reader, feed, 12);
        floating = toggle("Floating text feed", saved.getBoolean("floating", false)); add(reader, floating, 4);
        add(reader, Ui.text(app, "Show a movable reader button over the game while sharing.", 14, Ui.MUTED, false), 0);
        page.requestFocus();
    }
    private int dp(int value) { return Ui.dp(app, value); }
    private void pad(View v, int x, int y) { v.setPadding(dp(x), dp(y), dp(x), dp(y)); }
    private LinearLayout column() { LinearLayout l = new LinearLayout(app); l.setOrientation(LinearLayout.VERTICAL); return l; }
    private void add(LinearLayout parent, View v, int margin) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(margin); parent.addView(v, lp);
    }
    private LinearLayout card(String heading) {
        LinearLayout box = column(); pad(box, 16, 16);
        box.setBackground(Ui.surface(app, Ui.CARD, 20, Ui.EDGE));
        TextView h = Ui.text(app, heading, 20, Ui.INK, true);
        h.setAccessibilityHeading(true);
        box.addView(h); add(page, box, 16); return box;
    }
    private EditText field(LinearLayout box, String label, String value, String hint, int type) {
        TextView title = Ui.text(app, label, 13, Ui.MUTED, true);
        EditText input = new EditText(app);
        input.setId(View.generateViewId()); title.setLabelFor(input.getId()); box.addView(title);
        input.setSingleLine(true); input.setInputType(type); input.setTextSize(16);
        input.setImeOptions(EditorInfo.IME_ACTION_NEXT); input.setTextColor(Ui.INK); input.setHintTextColor(Ui.MUTED);
        input.setBackground(Ui.surface(app, Ui.PAGE, 10, Ui.EDGE)); pad(input, 11, 5); input.setMinHeight(dp(48));
        input.setHint(hint); input.setText(value); add(box, input, 5); return input;
    }
    private Switch toggle(String label, boolean checked) {
        Switch control = new Switch(app); control.setText(label); control.setTextSize(16); control.setTextColor(Ui.INK);
        control.setMinHeight(dp(48)); control.setChecked(checked); return control;
    }
    private Button action(String label, boolean primary) {
        Button button = new Button(app); button.setText(label); button.setAllCaps(false); button.setTextSize(16);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL)); button.setMinHeight(dp(48));
        button.setTextColor(primary ? Ui.ON_ACCENT : Ui.INK); button.setStateListAnimator(null);
        button.setBackground(Ui.button(app, primary ? Ui.ACCENT : Ui.CARD, 12, primary ? 0 : Ui.EDGE)); return button;
    }
}
