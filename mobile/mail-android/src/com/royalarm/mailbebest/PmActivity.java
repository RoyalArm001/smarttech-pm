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
public class PmActivity extends SuiteActivity {
    private static final String HOME = "https://bebest.am/";
    private static final int UPLOAD = 81, SAVE = 82;
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private WebView web;
    private String pendingDownload;
    private ValueCallback<Uri[]> upload;
    private TextView error;
    private ProgressBar progress;
    private ImageButton fallbackMenu;
    @Override boolean isConsentPage() { return consent; }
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

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        AppLanguage.init(this);
        consent = new ComponentName(this, MailActivity.class).equals(getCallingActivity())
            && getIntent().hasExtra("authorize");
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);
        root.setOnApplyWindowInsetsListener((v, i) -> {
            int left, top, right, bottom;
            if (Build.VERSION.SDK_INT >= 30) {
                Insets sys = i.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout());
                Insets nav = i.getInsets(WindowInsets.Type.navigationBars());
                Insets ime = i.getInsets(WindowInsets.Type.ime());
                left = sys.left; top = sys.top; right = sys.right;
                bottom = ime.bottom > 0 ? ime.bottom : (nav.bottom > dp(28) ? nav.bottom : 0);
            } else {
                left = i.getSystemWindowInsetLeft();
                top = i.getSystemWindowInsetTop();
                right = i.getSystemWindowInsetRight();
                int sysBottom = i.getSystemWindowInsetBottom();
                bottom = sysBottom > dp(34) ? sysBottom : 0;
            }
            v.setPadding(left, top, right, bottom);
            return i;
        });
        getWindow().setStatusBarColor(Color.WHITE);
        getWindow().setNavigationBarColor(Color.WHITE);
        int sysUi = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        if (Build.VERSION.SDK_INT >= 26) sysUi |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        getWindow().getDecorView().setSystemUiVisibility(sysUi);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        if (!consent) {
            addUpdateBanner(root);
        } else {
            Button cancel = new Button(this);
            cancel.setAllCaps(false);
            cancel.setText(Ui.t("backToMailBebest"));
            cancel.setOnClickListener(v -> finish());
            root.addView(cancel, -1, -2);
        }
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        root.addView(progress, -1, dp(2));
        error = new TextView(this);
        error.setTextColor(0xff1e53c8); error.setGravity(Gravity.CENTER);
        error.setPadding(dp(20),dp(20),dp(20),dp(20));
        error.setVisibility(View.GONE);
        root.addView(error, -1, dp(140));
        web = new WebView(this);
        FrameLayout panel = new FrameLayout(this);
        root.addView(panel, new LinearLayout.LayoutParams(-1, 0, 1));
        panel.addView(web, -1, -1);
        if (!consent) {
            // Older PM servers and offline pages have no integrated app menu yet.
            fallbackMenu = new ImageButton(this);
            fallbackMenu.setImageResource(R.drawable.ic_suite);
            fallbackMenu.setColorFilter(0xff2054c4);
            fallbackMenu.setBackgroundColor(Color.TRANSPARENT);
            fallbackMenu.setContentDescription(Ui.t("appMenu"));
            fallbackMenu.setVisibility(View.GONE);
            fallbackMenu.setOnClickListener(v -> appMenu());
            FrameLayout.LayoutParams menuLayout = new FrameLayout.LayoutParams(dp(44), dp(44), Gravity.START | Gravity.TOP);
            menuLayout.setMarginStart(dp(12));
            menuLayout.topMargin = dp(5);
            panel.addView(fallbackMenu, menuLayout);
        }
        WebSettings settings = web.getSettings();
        String verName = "2.8";
        try { verName = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception ignored) {}
        String baseUa = settings.getUserAgentString();
        if (baseUa == null || !baseUa.contains("BebestPM-Android")) {
            settings.setUserAgentString((baseUa == null ? "" : baseUa) + " BebestPM-Android/" + verName + " BebestShell/1");
        }
        settings.setSafeBrowsingEnabled(true);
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
                if (!consent && "bebest-app://menu".equals(dest.toString()) && request.hasGesture() &&
                    view.getUrl() != null && trusted(Uri.parse(view.getUrl()))) {
                    appMenu();
                    return true;
                }
                if (trusted(dest)) return false;
                if (consent && view.getUrl() != null && trusted(Uri.parse(view.getUrl())) &&
                    "mailbebest".equals(dest.getScheme()) && "callback".equals(dest.getEncodedAuthority())) {
                    setResult(RESULT_OK, new Intent().setData(dest));
                    finish();
                } else if (!consent && request.hasGesture() && "https".equals(dest.getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, dest).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (ActivityNotFoundException ignored) {}
                }
                return true;
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!consent && trusted(Uri.parse(url))) {
                    view.evaluateJavascript("!!document.getElementById('nativeSuiteMenu')", result -> {
                        if (!isDestroyed()) fallbackMenu.setVisibility("true".equals(result) ? View.GONE : View.VISIBLE);
                    });
                }
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError e) {
                if (req.isForMainFrame()) { if (!consent) fallbackMenu.setVisibility(View.VISIBLE); web.setVisibility(View.GONE); error.setVisibility(View.VISIBLE); }
            }
        });
        String first = consent ? getIntent().getStringExtra("authorize") : HOME;
        if (first == null || !trusted(Uri.parse(first)) || (consent && !first.startsWith(HOME + "#mail-app-auth?"))) {
            finish(); return;
        }
        error.setOnClickListener(v -> { error.setVisibility(View.GONE); web.setVisibility(View.VISIBLE); web.loadUrl(first); });
        web.setDownloadListener((url, ua, disposition, type, length) -> {
            if (consent || !trusted(Uri.parse(url))) { message(Ui.t("fileUnavailable")); return; }
            pendingDownload = url;
            Intent pick = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(type == null ? "application/octet-stream" : type)
                .putExtra(Intent.EXTRA_TITLE, new File(URLUtil.guessFileName(url, disposition, type)).getName());
            try { startActivityForResult(pick, SAVE); }
            catch (ActivityNotFoundException ex) { message(Ui.t("couldNotOpenTheFilePicker")); }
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
                message(Ui.t("fileSaved"));
            } catch (Exception ex) { message(Ui.t("couldNotDownloadFile")); }
        });
    }

    private volatile boolean checkingPm;
    private final Runnable pmAlerts = new Runnable() {
        @Override public void run() {
            if (!checkingPm) return;
            if (AppAlerts.enabled(PmActivity.this))
                work.execute(() -> AlertJob.checkPm(getApplicationContext(), false, () -> checkingPm));
            handler.postDelayed(this, 60000L);
        }
    };
    private final Handler handler = new Handler(Looper.getMainLooper());
    @Override protected void onResume() {
        super.onResume();
        error.setText(Ui.t("connectionRetry"));
        if (web != null) web.onResume();
        checkingPm = !consent;
        if (checkingPm) handler.postDelayed(pmAlerts, 8000L);
    }
    @Override protected void onPause() {
        checkingPm = false;
        handler.removeCallbacks(pmAlerts);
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
