package ai.ml.tickdeck;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

public class MainActivity extends Activity implements View.OnClickListener, Runnable {

    private static final String PREFS = "tickdeck";
    private static final String KEY_URL = "desk_url";
    private static final String DEFAULT_URL = "http://127.0.0.1:8080/";

    private static class DeskClient extends WebViewClient {
        private final MainActivity owner;

        DeskClient(MainActivity owner) {
            this.owner = owner;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            owner.spinner.setVisibility(View.GONE);
        }
    }

    WebView web;
    LinearLayout help;
    ProgressBar spinner;
    EditText urlField;
    String deskUrl;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        deskUrl = prefs.getString(KEY_URL, DEFAULT_URL);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0b0f14"));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        web.setBackgroundColor(Color.parseColor("#0b0f14"));
        web.setWebViewClient(new DeskClient(this));
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        spinner = new ProgressBar(this);
        FrameLayout.LayoutParams sp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sp.gravity = Gravity.CENTER;
        spinner.setVisibility(View.GONE);
        root.addView(spinner, sp);

        help = buildHelp();
        help.setVisibility(View.GONE);
        root.addView(help, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
        load(deskUrl);
    }

    private LinearLayout buildHelp() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));

        TextView title = new TextView(this);
        title.setText("Desk not reachable");
        title.setTextColor(Color.parseColor("#e8eef6"));
        title.setTextSize(22);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        box.addView(title);

        TextView body = new TextView(this);
        body.setText("The dashboard is served by the Node process, so it has to be running first. In Termux:\n\n"
                + "  cd ~/tickdeck\n  node server.js\n\n"
                + "Then press Open. On a laptop in the same Wi-Fi, use http://<laptop-ip>:8080 here instead.");
        body.setTextColor(Color.parseColor("#9fb0c3"));
        body.setTextSize(15);
        body.setPadding(0, dp(12), 0, dp(16));
        box.addView(body);

        urlField = new EditText(this);
        urlField.setText(deskUrl);
        urlField.setSingleLine(true);
        urlField.setTextColor(Color.parseColor("#e8eef6"));
        urlField.setHint("http://127.0.0.1:8080/");
        box.addView(urlField);

        Button open = new Button(this);
        open.setText("Open");
        open.setOnClickListener(this);
        box.addView(open);

        return box;
    }

    @Override
    public void onClick(View v) {
        String typed = urlField.getText().toString().trim();
        if (typed.isEmpty()) typed = DEFAULT_URL;
        if (!typed.startsWith("http://") && !typed.startsWith("https://")) typed = "http://" + typed;
        if (!typed.endsWith("/")) typed = typed + "/";
        deskUrl = typed;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, deskUrl).apply();
        help.setVisibility(View.GONE);
        load(deskUrl);
    }

    @Override
    public void run() {
        if (spinner.getVisibility() == View.VISIBLE) {
            spinner.setVisibility(View.GONE);
            web.setVisibility(View.GONE);
            help.setVisibility(View.VISIBLE);
        }
    }

    private void load(String url) {
        spinner.setVisibility(View.VISIBLE);
        help.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        web.loadUrl(url);
        web.postDelayed(this, 6000);
    }

    @Override
    public void onBackPressed() {
        if (web.getVisibility() == View.VISIBLE && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
    }
}
