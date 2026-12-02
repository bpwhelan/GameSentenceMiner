package org.gamesentenceminer.remote;

import android.app.Activity;
import android.os.Bundle;
import android.widget.FrameLayout;

public final class ReaderActivity extends Activity {
    private FeedView reader;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout page = new FrameLayout(this);
        page.setBackgroundColor(Ui.PAGE);
        page.setFitsSystemWindows(true);
        reader = new FeedView(this, false, this::finish, getIntent().getStringExtra("localGame"));
        page.addView(reader);
        setContentView(page);
    }

    @Override protected void onResume() { super.onResume(); reader.setReading(true); }
    @Override protected void onPause() { reader.setReading(false); super.onPause(); }
    @Override public void onBackPressed() { reader.back(); }
    @Override protected void onDestroy() { reader.release(); super.onDestroy(); }
}
