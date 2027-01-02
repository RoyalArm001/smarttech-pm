package com.royalarm.mailbebest;

import android.app.*;
import android.content.*;
import android.graphics.*;
import android.net.Uri;
import android.os.*;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.*;
import java.net.URL;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;

// Single launcher for the PM workspace and the native Mail module.
public class PmActivity extends Activity {
    private static final String HOME = "https://bebest.am/";
    private static final int UPLOAD = 81, SAVE = 82;
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private WebView web;
    private String pendingDownload;
    private ValueCallback<Uri[]> upload;
    private TextView error;
    private ProgressBar progress;
    private Button updates;
    private boolean consent;

    static boolean trusted(Uri uri) {
        return uri != null && "https".equals(uri.getScheme()) &&
            "bebest.am".equalsIgnoreCase(uri.getEncodedAuthority());
    }
    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    static void showMail(Activity owner) {
        owner.startActivity(new Intent(owner, MailActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
    }
    static void showPm(Activity owner) {
        owner.startActivity(new Intent(owner, PmActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
    }

    static LinearLayout tabs(Activity activity, boolean projects) {
        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setBackgroundColor(Color.WHITE);
        int unit = (int)(activity.getResources().getDisplayMetrics().density * 8);
        bar.setPadding(unit, unit / 2, unit, unit / 2);
        for (int i = 0; i < 2; i++) {
            final boolean pm = i == 0;
            boolean current = projects == pm;
            Button b = new Button(activity);
            b.setAllCaps(false); b.setStateListAnimator(null);
            b.setText(pm ? "Bebest PM" : "Mail Bebest");
            b.setTypeface(Typeface.DEFAULT_BOLD);
            b.setTextSize(14); b.setTextColor(current ? 0xff184bcb : 0xff4b5e78);
            b.setPadding(unit, 0, unit, 0);
            b.setSelected(current);
            android.graphics.drawable.GradientDrawable shape = new android.graphics.drawable.GradientDrawable();
            shape.setColor(current ? 0xffe4eeff : Color.TRANSPARENT);
            shape.setCornerRadius(unit * 1.5f);
            b.setBackground(shape);
            if (!current) b.setOnClickListener(v -> { if (pm) showPm(activity); else showMail(activity); });
            bar.addView(b, new LinearLayout.LayoutParams(0, unit * 6, 1));
        }
        return bar;
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        consent = new ComponentName(this, MailActivity.class).equals(getCallingActivity())
            && getIntent().hasExtra("authorize");
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);
        root.setOnApplyWindowInsetsListener((v, i) -> {
            v.setPadding(i.getSystemWindowInsetLeft(), i.getSystemWindowInsetTop(), i.getSystemWindowInsetRight(), i.getSystemWindowInsetBottom());
            return i;
        });
        getWindow().setStatusBarColor(Color.WHITE);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        if (!consent) {
            root.addView(tabs(this, true), -1, -2);
            updates = new Button(this);
            updates.setAllCaps(false);
            updates.setVisibility(View.GONE);
            root.addView(updates, -1, -2);
        } else {
            Button cancel = new Button(this);
            cancel.setAllCaps(false);
            cancel.setText("‹  Վերադառնալ Mail Bebest");
            cancel.setOnClickListener(v -> finish());
            root.addView(cancel, -1, -2);
        }
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        root.addView(progress, -1, dp(3));
        error = new TextView(this);
        error.setText("Չհաջողվեց միանալ bebest.am-ին։ Սեղմեք՝ նորից փորձելու համար։");
        error.setTextColor(0xff1e53c8); error.setGravity(Gravity.CENTER);
        error.setPadding(dp(20),dp(20),dp(20),dp(20));
        error.setVisibility(View.GONE);
        root.addView(error, -1, dp(140));
        web = new WebView(this);
        root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int value) {
                progress.setProgress(value);
                progress.setVisibility(value == 100 ? View.GONE : View.VISIBLE);
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (consent || !trusted(Uri.parse(view.getUrl() == null ? "" : view.getUrl()))) return false;
                if (upload != null) upload.onReceiveValue(null);
                upload = cb;
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*")
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try { startActivityForResult(pick, UPLOAD); }
                catch (ActivityNotFoundException ex) { upload = null; cb.onReceiveValue(null); }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri dest = request.getUrl();
                if (!request.isForMainFrame()) return !trusted(dest);
                if (trusted(dest)) return false;
                if (consent && "mailbebest".equals(dest.getScheme()) && "callback".equals(dest.getEncodedAuthority())) {
                    setResult(RESULT_OK, new Intent().setData(dest));
                    finish();
                } else if (!consent && request.hasGesture() && "https".equals(dest.getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, dest).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (ActivityNotFoundException ignored) {}
                }
                return true;
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError e) {
                if (req.isForMainFrame()) { web.setVisibility(View.GONE); error.setVisibility(View.VISIBLE); }
            }
        });
        String first = consent ? getIntent().getStringExtra("authorize") : HOME;
        if (first == null || !trusted(Uri.parse(first)) || (consent && !first.startsWith(HOME + "#mail-app-auth?"))) {
            finish(); return;
        }
        error.setOnClickListener(v -> { error.setVisibility(View.GONE); web.setVisibility(View.VISIBLE); web.loadUrl(first); });
        web.setDownloadListener((url, ua, disposition, type, length) -> {
            if (consent || !trusted(Uri.parse(url))) { message("Ֆայլը հասանելի չէ։"); return; }
            pendingDownload = url;
            Intent pick = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(type == null ? "application/octet-stream" : type)
                .putExtra(Intent.EXTRA_TITLE, new File(URLUtil.guessFileName(url, disposition, type)).getName());
            try { startActivityForResult(pick, SAVE); }
            catch (ActivityNotFoundException ex) { message("Չհաջողվեց բացել ֆայլերի ընտրությունը։"); }
        });
        web.loadUrl(first);
    }

    private void message(String text) { runOnUiThread(() -> {
        if (!isDestroyed()) Toast.makeText(this, text, Toast.LENGTH_LONG).show();
    }); }

    @Override protected void onActivityResult(int req, int result, Intent data) {
        super.onActivityResult(req, result, data);
        if (req == UPLOAD && upload != null) {
            Uri[] picked = WebChromeClient.FileChooserParams.parseResult(result, data);
            if (result == RESULT_OK && data != null && data.getClipData() != null) {
                ClipData clip = data.getClipData();
                picked = new Uri[clip.getItemCount()];
                for (int i = 0; i < picked.length; ++i) picked[i] = clip.getItemAt(i).getUri();
            }
            if (picked != null) for (Uri uri : picked) {
                if (uri == null || !"content".equals(uri.getScheme())) { picked = null; break; }
            }
            upload.onReceiveValue(picked); upload = null;
        }
        if (req != SAVE || result != RESULT_OK || data == null || data.getData() == null ||
            !"content".equals(data.getData().getScheme()) || pendingDownload == null) return;
        Uri output = data.getData();
        String url = pendingDownload;
        pendingDownload = null;
        String cookies = CookieManager.getInstance().getCookie(url);
        work.execute(() -> {
            try {
                HttpsURLConnection c = (HttpsURLConnection)new URL(url).openConnection();
                try {
                    c.setConnectTimeout(15000); c.setReadTimeout(60000);
                    c.setInstanceFollowRedirects(false);
                    if (cookies != null) c.setRequestProperty("Cookie", cookies);
                    if (c.getResponseCode() != 200) throw new IOException();
                    try (InputStream in = c.getInputStream(); OutputStream out = getContentResolver().openOutputStream(output,"wt")) {
                        byte[] buffer = new byte[32768];
                        int n;
                        while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
                    }
                } finally { c.disconnect(); }
                message("Ֆայլը պահպանված է։");
            } catch (Exception ex) { message("Ֆայլը չհաջողվեց ներբեռնել։"); }
        });
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable check = this::checkUpdates;
    private long nextCheck;
    private void checkUpdates() {
        if (consent || isDestroyed()) return;
        long left = nextCheck - SystemClock.elapsedRealtime();
        if (left > 0) { handler.postDelayed(check, left); return; }
        nextCheck = SystemClock.elapsedRealtime() + 6 * 3600000L;
        handler.postDelayed(check, 6 * 3600000L);
        work.execute(() -> {
            try {
                int code = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
                MailUpdate release = MailUpdate.check(getPackageName(),code);
                runOnUiThread(() -> {
                    if (isDestroyed()) return;
                    updates.setVisibility(release == null ? View.GONE : View.VISIBLE);
                    if (release == null) return;
                    updates.setText("Bebest PM V" + release.version + "   ·   Թարմացնել");
                    updates.setOnClickListener(v -> {
                        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(release.url))); }
                        catch (ActivityNotFoundException ex) { message("Չհաջողվեց բացել հղումը։"); }
                    });
                });
            } catch (Exception ignored) {}
        });
    }
    @Override protected void onResume() { super.onResume(); if (web != null) web.onResume(); checkUpdates(); }
    @Override protected void onPause() {
        handler.removeCallbacks(check);
        if (web != null) web.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }
    @Override protected void onDestroy() {
        work.shutdownNow();
        if (upload != null) upload.onReceiveValue(null);
        if (web != null) { ((ViewGroup)web.getParent()).removeView(web); web.destroy(); }
        super.onDestroy();
    }
    private void back() {
        if (consent) finish();
        else if (web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }
    @Override public void onBackPressed() { back(); }
}
