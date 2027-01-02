package com.royalarm.mailbebest;

import android.app.*;
import android.content.*;
import android.database.Cursor;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.*;
import android.provider.OpenableColumns;
import android.text.*;
import android.view.*;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;
import java.io.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.concurrent.*;
import org.json.*;
import static com.royalarm.mailbebest.MailClient.*;

public final class MailActivity extends SuiteActivity {
    private static final int BLUE = 0xff215be4, INK = 0xff142340, MUTED = 0xff536785,
        BG = 0xfff3f6fc, TINT = 0xffe3edff, WHITE = Color.WHITE;
    private static final int ADD_FILE = 41, SAVE_FILE = 42, PM_CONSENT = 43;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = AlertJob.MAIL_WORKER;
    private SessionStore sessionStore;
    private MailClient client;
    private String version;
    private FrameLayout root;
    private LinearLayout page;
    private ProgressBar progress;
    private ScrollView scroll;
    private TextView notice;
    private String screen = "", account = "", email = "", folder = "INBOX", search = "";
    private JSONArray boxes = new JSONArray(), folders = new JSONArray(), messages = new JSONArray();
    private int number = 1, total, offset;
    private boolean busy, sending, active, closed, loggedIn;
    private boolean loginManualTab = false;
    private final ArrayList<Uri> files = new ArrayList<>();
    private LinearLayout fileList;
    private int downloadIndex;
    private long downloadUid;
    private Runnable discardDraft;

    private long syncDelayMs() {
        String mode = sessionStore.readSyncMode();
        if ("manual".equals(mode)) return -1L;
        return "fetch".equals(mode) ? 60000L : 15000L;
    }

    private void scheduleSyncTick() {
        main.removeCallbacks(refresh);
        if (!active) return;
        long delay = syncDelayMs();
        if (delay > 0) main.postDelayed(refresh, delay);
    }

    private final Runnable refresh = new Runnable() {
        public void run() {
            if (!active) return;
            if (loggedIn && hasWindowFocus() && screen.equals("list") && !busy && scroll.getScrollY() == 0)
                load(account, folder, search, number, true);
            long delay = syncDelayMs();
            if (delay > 0) main.postDelayed(this, delay);
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        AppLanguage.init(this);
        try {
            android.content.pm.PackageInfo app = getPackageManager().getPackageInfo(getPackageName(), 0);
            version = "V" + app.versionName;
        } catch (android.content.pm.PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
        sessionStore = new SessionStore(getApplicationContext());
        client = new MailClient(sessionStore, MailClient::https);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            int left, top, right, bottom;
            float d = getResources().getDisplayMetrics().density;
            if (Build.VERSION.SDK_INT >= 30) {
                Insets sys = insets.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout());
                Insets nav = insets.getInsets(WindowInsets.Type.navigationBars());
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                left = sys.left; top = sys.top; right = sys.right;
                bottom = ime.bottom > 0 ? ime.bottom : (nav.bottom > Math.round(28 * d) ? nav.bottom : Math.round(4 * d));
            } else {
                left = insets.getSystemWindowInsetLeft();
                top = insets.getSystemWindowInsetTop();
                right = insets.getSystemWindowInsetRight();
                int sysBottom = insets.getSystemWindowInsetBottom();
                bottom = sysBottom > Math.round(34 * d) ? sysBottom : Math.round(4 * d);
            }
            view.setPadding(left, top, right, bottom);
            return insets;
        });
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::goBack);
        start("startup");
        brand(page);
        run(false, () -> { AlertJob.attach(client); return client.restore(); }, remembered -> {
            if (remembered) enter();
            else login(false, "", true);
        });
    }

    private void handleBrowserCallback(Uri uri) {
        if (!"callback".equals(uri.getEncodedAuthority()) || !"".equals(uri.getEncodedPath()) ||
            uri.getFragment() != null || uri.getQueryParameters("code").size() != 1 ||
            uri.getQueryParameters("state").size() != 1) return;
        String code = uri.getQueryParameter("code");
        String state = uri.getQueryParameter("state");
        if (code == null || code.isEmpty()) return;
        run(false, () -> client.completeBrowserAuth(code, state), ok -> {
            if (!sessionStore.isSetupCompleted()) notificationsSetup(false);
            else enter();
        });
    }

    @Override protected void onResume() {
        super.onResume();
        active = true;
        scheduleSyncTick();
    }
    @Override protected void onPause() { active = false; main.removeCallbacks(refresh); super.onPause(); }
    @Override protected void onDestroy() {
        closed = true;
        ApkUpdater.composing = false;
        main.removeCallbacksAndMessages(null);
        worker.execute(() -> AlertJob.detach(client));
        super.onDestroy();
    }
    @Override public void onBackPressed() { goBack(); }
    private void goBack() {
        if (busy) return;
        switch (screen) {
            case "compose": discardDraft.run(); break;
            case "read": inbox(); break;
            case "sender": login(false, "", true); break;
            case "editSender": inbox(); break;
            case "mfa": login(false, "", true); break;
            case "notifications":
                if (loggedIn) inbox();
                else login(false, "", true);
                break;
            case "login":
                if (loggedIn || client.hasAnyAccount()) enter();
                else PmActivity.showPm(this);
                break;
            case "list":
                if (number > 1 || !search.isEmpty() || !folder.equals("INBOX")) load(account, "INBOX", "", 1, false);
                else PmActivity.showPm(this);
                break;
            default: finish();
        }
    }

    private interface Task<T> { T call() throws Exception; }
    private interface Done<T> { void show(T value); }
    private <T> void run(boolean quiet, Task<T> task, Done<T> done) {
        if (busy || closed) return;
        busy = true;
        if (sending) setEditable(page, false);
        notice.setVisibility(View.GONE);
        if (!quiet) progress.setVisibility(View.VISIBLE);
        worker.execute(() -> {
            try {
                T value = task.call();
                main.post(() -> {
                    if (closed) return;
                    busy = false;
                    progress.setVisibility(View.INVISIBLE);
                    done.show(value);
                });
            } catch (Exception e) {
                boolean expired = e instanceof Problem && ((Problem)e).expired;
                if (expired) client.clearSessionOnly();
                main.post(() -> {
                    if (closed) return;
                    busy = false;
                    progress.setVisibility(View.INVISIBLE);
                    String text = e instanceof Problem ? e.getMessage() :
                        sending ? Ui.t("checkSentBeforeTryingAgainTo") :
                        Ui.t("connectionFailedTryAgain");
                    if (sending) setEditable(page, true);
                    sending = false;
                    if (expired) {
                        reset();
                        if (client.hasDirectAccounts()) enter();
                    }
                    error(text);
                });
            }
        });
    }
    private void setEditable(View view, boolean enabled) {
        if (view instanceof EditText) view.setEnabled(enabled);
        if (view instanceof ViewGroup) {
            ViewGroup children = (ViewGroup)view;
            for (int i=0; i<children.getChildCount(); i++) setEditable(children.getChildAt(i), enabled);
        }
    }
    private void error(String message) {
        notice.setText(message);
        notice.setVisibility(View.VISIBLE);
    }
    private int d(int dp) { return Math.round(dp * getResources().getDisplayMetrics().density); }
    private GradientDrawable shape(int color, int radius) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(color); bg.setCornerRadius(d(radius)); return bg;
    }
    private GradientDrawable outlined(int fill, int strokeColor, int radius) {
        GradientDrawable bg = shape(fill, radius);
        bg.setStroke(d(1), strokeColor);
        return bg;
    }
    private LinearLayout group(LinearLayout parent, boolean horizontal) {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(horizontal ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        if (horizontal) l.setGravity(Gravity.CENTER_VERTICAL);
        if (parent != null) parent.addView(l, -1, -2);
        return l;
    }
    private void gap(LinearLayout p, int height) { p.addView(new Space(this), -1, d(height)); }
    private void stretch(View v) { v.setLayoutParams(new LinearLayout.LayoutParams(0, -2, 1)); }
    private TextView text(LinearLayout p, String s, int size, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(size); t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        p.addView(t, -2, -2); return t;
    }
    private TextView title(LinearLayout p, String s) {
        TextView t = text(p, s, 21, INK, true);
        t.setMaxLines(2); t.setEllipsize(TextUtils.TruncateAt.END);
        return t;
    }
    private Button button(LinearLayout p, String name, boolean primary, Runnable click) {
        Button b = new Button(this);
        b.setText(name); b.setAllCaps(false); b.setTextSize(14);
        b.setMinWidth(0); b.setMinimumWidth(0); b.setMinHeight(d(48));
        b.setPadding(d(12), d(8), d(12), d(8));
        b.setTypeface(Typeface.DEFAULT_BOLD); b.setTextColor(primary ? WHITE : BLUE);
        b.setBackground(new android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(0x26000000), shape(primary ? BLUE : TINT, 14), null));
        b.setStateListAnimator(null);
        if (click != null) b.setOnClickListener(v -> { if (!busy) click.run(); });
        p.addView(b, p.getOrientation() == LinearLayout.HORIZONTAL ? -2 : -1, -2);
        return b;
    }
    private EditText field(LinearLayout p, String hint, int type) {
        EditText e = new EditText(this);
        e.setHint(hint); e.setTextSize(16); e.setTextColor(INK); e.setHintTextColor(MUTED);
        e.setSingleLine(true); e.setInputType(type); e.setBackground(shape(WHITE, 13));
        e.setPadding(d(14), d(14), d(14), d(14)); e.setMinHeight(d(52));
        e.setSaveEnabled(false); p.addView(e, -1, -2);
        return e;
    }
    private Spinner secSpinner(LinearLayout p, String selectedSec) {
        Spinner s = new Spinner(this);
        ArrayAdapter<String> ad = new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, new String[]{"TLS", "STARTTLS"});
        s.setAdapter(ad);
        int idx = "starttls".equalsIgnoreCase(selectedSec) ? 1 : 0;
        s.setSelection(idx);
        s.setBackground(shape(WHITE, 12));
        s.setMinimumHeight(d(48));
        p.addView(s, -2, -2);
        return s;
    }
    private void start(String name) {
        ((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(root.getWindowToken(), 0);
        alertStatus = null;
        loginLabels.clear();
        screen = name;
        root.removeAllViews();
        LinearLayout body = group(null, false);
        root.addView(body, -1, -1);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setIndeterminate(true); progress.setVisibility(View.INVISIBLE); body.addView(progress, -1, d(4));
        notice = text(body, "", 14, 0xff9e3026, false);
        notice.setPadding(d(16), d(8), d(16), d(8)); notice.setVisibility(View.GONE);
        ApkUpdater.composing = name.equals("compose");
        addUpdateBanner(body);
        scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        body.addView(scroll, -1, -1);
        page = group(null, false);
        page.setPadding(d(16), d(6), d(16), d(8));
        scroll.addView(page, -1, -2);
    }
    private void brand(LinearLayout host) {
        LinearLayout row = group(host, true);
        Button back = button(row, "‹", false, () -> PmActivity.showPm(this));
        back.setContentDescription("Bebest PM");
        back.setTextSize(22);
        Space flexible = new Space(this);
        row.addView(flexible, new LinearLayout.LayoutParams(0, 1, 1));
        if (screen.equals("login") || screen.equals("mfa") || screen.equals("list")) languageButton(row);
        if (screen.equals("login") || screen.equals("mfa") || screen.equals("list")) {
            row.addView(new Space(this), d(8), 1);
            Button more = button(row, "•••", false, screen.equals("list") ? this::menu : this::appMenu);
            more.setContentDescription(Ui.t("mailMenu"));
        }
        gap(host, 14);
    }

    private void senderPage(DirectMail.AccountConfig cfg, boolean persist, boolean editing) {
        start(editing ? "editSender" : "sender");
        if (!editing) text(page, Ui.t("step2Of2"), 13, BLUE, true);
        gap(page, 10);
        title(page, Ui.t("senderDetails"));
        gap(page, 6);
        text(page, cfg.email, 15, BLUE, true);
        gap(page, 20);
        text(page, Ui.t("senderName"), 14, INK, true); gap(page, 6);
        EditText name = field(page, Ui.t("fullName"), InputType.TYPE_CLASS_TEXT |
            InputType.TYPE_TEXT_VARIATION_PERSON_NAME | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        name.setFilters(new InputFilter[]{new InputFilter.LengthFilter(100)});
        name.setText(cfg.displayName);
        gap(page, 6);
        text(page, Ui.t("recipientsWillSeeThisNameOn"), 13, MUTED, false);
        gap(page, 18);
        text(page, Ui.t("signature"), 14, INK, true); gap(page, 6);
        EditText signature = field(page, Ui.t("canBeLeftBlank"), InputType.TYPE_CLASS_TEXT);
        signature.setSingleLine(false);
        signature.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        signature.setMinLines(3); signature.setGravity(Gravity.TOP);
        signature.setFilters(new InputFilter[]{new InputFilter.LengthFilter(2000)});
        signature.setText(cfg.signature);
        final boolean[] automatic = { !editing && cfg.displayName.isEmpty() };
        signature.setOnFocusChangeListener((v, focused) -> { if (focused) automatic[0] = false; });
        name.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            public void onTextChanged(CharSequence s, int a, int b, int c) {
                if (automatic[0]) signature.setText(s.toString().trim().isEmpty() ? "" : Ui.t("closing") + s.toString().trim());
            }
            public void afterTextChanged(Editable s) {}
        });
        gap(page, 6);
        text(page, Ui.t("youCanEditOrRemoveThe"), 13, MUTED, false);
        gap(page, 22);
        button(page, editing ? Ui.t("save") : Ui.t("saveAndContinue"), true, () -> {
            String display = name.getText().toString().trim(), sign = signature.getText().toString();
            if (display.isEmpty()) { name.setError(Ui.t("enterYourName")); name.requestFocus(); return; }
            run(false, () -> client.saveSender(cfg, display, sign, persist), added -> {
                account = added.id;
                if (editing) inbox();
                else if (!sessionStore.isSetupCompleted()) notificationsSetup(false);
                else enter();
            });
        });
        gap(page, 8);
        button(page, Ui.t("goBack"), false, this::goBack);
    }

    // Update labels in place. Never reconstruct password, server or two-factor fields.
    private final ArrayList<Runnable> loginLabels = new ArrayList<>();

    private <T extends TextView> T bindLogin(T view, String key) {
        Runnable update = () -> {
            if (view instanceof EditText) view.setHint(Ui.t(key));
            else view.setText(Ui.t(key));
        };
        update.run();
        loginLabels.add(update);
        return view;
    }
    private Button loginButton(LinearLayout parent, String key, boolean primary, Runnable action) {
        return bindLogin(button(parent, "", primary, action), key);
    }
    private TextView loginText(LinearLayout parent, String key, int size, int color, boolean bold) {
        return bindLogin(text(parent, "", size, color, bold), key);
    }
    private TextView loginTitle(LinearLayout parent, String key) {
        return bindLogin(title(parent, ""), key);
    }
    private EditText loginField(LinearLayout parent, String key, int type) {
        return bindLogin(field(parent, "", type), key);
    }

    private void languageButton(LinearLayout row) {
        Button lang = button(row, Ui.language().toUpperCase(java.util.Locale.ROOT), false, null);
        lang.setContentDescription(Ui.t("appLanguage"));
        lang.setOnClickListener(view -> {
            if (busy) return;
            int current = java.util.Arrays.asList(AppLanguage.CODES).indexOf(Ui.language());
            new AlertDialog.Builder(this).setTitle(Ui.t("appLanguage"))
                .setSingleChoiceItems(AppLanguage.NAMES, current, (dialog, index) -> {
                    dialog.dismiss();
                    if (current == index || busy) return;
                    AppLanguage.select(this, index);
                    if (screen.equals("list")) { inbox(); return; }
                    lang.setText(Ui.language().toUpperCase(java.util.Locale.ROOT));
                    lang.setContentDescription(Ui.t("appLanguage"));
                    for (Runnable update : loginLabels) update.run();
                    notice.setVisibility(View.GONE);
                }).show();
        });
    }

    private void login(boolean mfa, String address, boolean save) {
        start(mfa ? "mfa" : "login");
        page.setGravity(Gravity.TOP);
        if (client.hasAnyAccount() && !mfa) {
            loginButton(page, "returnToMailbox", false, this::enter);
            gap(page, 12);
        }
        brand(page);
        loginTitle(page, mfa ? "twoStepVerification" : "connectMailbox");
        gap(page, 6);
        loginText(page, mfa ? "enterTheVerificationCode" : "chooseHowToSignIn", 14, MUTED, false);
        gap(page, 16);

        if (!mfa) {
            LinearLayout tabs = group(page, true);
            tabs.setBackground(shape(WHITE, 14));
            tabs.setPadding(d(4), d(4), d(4), d(4));
            Button b1 = button(tabs, "Bebest PM", !loginManualTab, () -> { loginManualTab = false; login(false, address, save); });
            stretch(b1);
            tabs.addView(new Space(this), d(6), 1);
            Button b2 = loginButton(tabs, "manual", loginManualTab, () -> { if (!loginManualTab) { loginManualTab = true; login(false, address, save); } });
            stretch(b2);
            gap(page, 16);
        }

        if (!mfa && loginManualTab) {
            loginText(page, "email", 13, MUTED, true); gap(page, 6);
            EditText mEmail = loginField(page, "emailAddress", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
            gap(page, 8);
            loginText(page, "password", 13, MUTED, true); gap(page, 6);
            EditText mPass = loginField(page, "emailPassword", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            gap(page, 8);
            CheckBox custom = new CheckBox(this);
            bindLogin(custom, "setUpServersManually");
            custom.setTextColor(MUTED);
            custom.setMinHeight(d(44));
            page.addView(custom);
            LinearLayout advPanel = group(page, false);
            advPanel.setVisibility(View.GONE);
            advPanel.setBackground(outlined(TINT, 0xffd6e2f8, 16));
            advPanel.setPadding(d(12), d(12), d(12), d(12));
            loginText(advPanel, "incomingMailImap", 13, INK, true);
            gap(advPanel, 6);
            EditText imapHost = loginField(advPanel, "imapServer", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            gap(advPanel, 6);
            LinearLayout imapRow = group(advPanel, true);
            EditText imapPort = loginField(imapRow, "port", InputType.TYPE_CLASS_NUMBER); imapPort.setText("993"); stretch(imapPort);
            imapRow.addView(new Space(this), d(8), 1);
            Spinner imapSec = secSpinner(imapRow, "tls");
            gap(advPanel, 8);
            loginText(advPanel, "outgoingMailSmtp", 13, INK, true); gap(advPanel, 6);
            EditText smtpHost = loginField(advPanel, "smtpServer", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            gap(advPanel, 6);
            LinearLayout smtpRow = group(advPanel, true);
            EditText smtpPort = loginField(smtpRow, "port", InputType.TYPE_CLASS_NUMBER); smtpPort.setText("465"); stretch(smtpPort);
            smtpRow.addView(new Space(this), d(8), 1);
            Spinner smtpSec = secSpinner(smtpRow, "tls");
            gap(advPanel, 8);
            EditText customUser = loginField(advPanel, "usernameIfDifferent", InputType.TYPE_CLASS_TEXT);
            gap(advPanel, 6);

            custom.setOnCheckedChangeListener((button, checked) -> {
                if (checked && imapHost.length() == 0 && smtpHost.length() == 0) {
                    DirectMail.ServerProfile g = DirectMail.guess(mEmail.getText().toString().trim());
                    imapHost.setText(g.imapHost); imapPort.setText(String.valueOf(g.imapPort));
                    smtpHost.setText(g.smtpHost); smtpPort.setText(String.valueOf(g.smtpPort));
                    imapSec.setSelection("starttls".equals(g.imapSecurity) ? 1 : 0);
                    smtpSec.setSelection("starttls".equals(g.smtpSecurity) ? 1 : 0);
                }
                advPanel.setVisibility(checked ? View.VISIBLE : View.GONE);
            });

            gap(page, 6);
            CheckBox remember = new CheckBox(this);
            bindLogin(remember, "rememberMeOnThisDevice"); remember.setTextColor(INK); remember.setChecked(save);
            page.addView(remember);
            gap(page, 12);
            loginButton(page, "continue", true, () -> {
                String em = mEmail.getText().toString().trim().toLowerCase(java.util.Locale.ROOT);
                String pw = mPass.getText().toString();
                if (!android.util.Patterns.EMAIL_ADDRESS.matcher(em).matches() || pw.isEmpty()) { error(Ui.t("enterAValidEmailAndPassword")); return; }
                boolean persist = remember.isChecked();
                boolean useAuto = !custom.isChecked();
                String cu = useAuto ? "" : customUser.getText().toString().trim();
                String ih = imapHost.getText().toString().trim(), sh = smtpHost.getText().toString().trim();
                int ip = parsePort(imapPort.getText().toString(), 0), sp = parsePort(smtpPort.getText().toString(), 0);
                String isec = imapSec.getSelectedItemPosition() == 1 ? "starttls" : "tls";
                String ssec = smtpSec.getSelectedItemPosition() == 1 ? "starttls" : "tls";
                if (!useAuto && (ih.isEmpty() || sh.isEmpty() || ip < 1 || ip > 65535 || sp < 1 || sp > 65535)) {
                    error(Ui.t("checkTheServerAddressesAndPorts")); return;
                }
                run(false, () -> {
                    DirectMail.ServerProfile p = useAuto
                        ? DirectMail.discover(em, true)
                        : new DirectMail.ServerProfile(em, ih, ip, isec, sh, sp, ssec);
                    return client.verifyDirectAccount(new DirectMail.AccountConfig(
                        "", em, "", cu, pw, p.imapHost, p.imapPort, p.imapSecurity, p.smtpHost, p.smtpPort, p.smtpSecurity));
                }, verified -> {
                    mPass.setText("");
                    senderPage(verified, persist, false);
                });
            });
            gap(page, 20); text(page, "bebest.am    ·    Android " + version, 13, MUTED, false);
            return;
        }

        if (!mfa) {
            loginButton(page, "signInWithBebestPm", true, () -> {
                try {
                    String authUrl = client.startBrowserAuth(true);
                    startActivityForResult(new Intent(this, PmActivity.class)
                        .putExtra("authorize", authUrl), PM_CONSENT);
                } catch (Exception ex) {
                    error(Ui.t("couldNotOpenTheBrowserTry"));
                }
            });
            gap(page, 12);
            TextView orText = loginText(page, "orEnterYourBebestAmCredentials", 12, MUTED, false);
            orText.setGravity(Gravity.CENTER);
            gap(page, 10);
        }

        EditText user = loginField(page, "workEmail", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        user.setText(address); user.setEnabled(!mfa); gap(page, 10);
        EditText secret = loginField(page, mfa ? "verificationCode" : "bebestPmPassword",
            mfa ? InputType.TYPE_CLASS_NUMBER : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        gap(page, 8);
        CheckBox remember = new CheckBox(this);
        bindLogin(remember, "rememberMeOnThisDevice"); remember.setTextColor(INK); remember.setChecked(save);
        page.addView(remember); gap(page, 12);
        loginButton(page, mfa ? "confirm" : "signIn", !mfa ? false : true, () -> {
            String addr = user.getText().toString().trim(), value = secret.getText().toString();
            if (addr.isEmpty() || value.trim().isEmpty()) { error(Ui.t("fillInAllFields")); return; }
            boolean persist = remember.isChecked();
            secret.setText("");
            run(false, () -> client.login(addr, mfa ? "" : value, mfa ? value.trim() : "", persist), ok -> {
                if (ok) {
                    if (!sessionStore.isSetupCompleted()) notificationsSetup(false);
                    else enter();
                } else login(true, addr, persist);
            });
        });
        if (mfa) { gap(page, 10); loginButton(page, "goBack", false, this::goBack); }
        gap(page, 20); text(page, "bebest.am    ·    Android " + version, 13, MUTED, false);
    }

    private static int parsePort(String raw, int def) {
        try { int p = Integer.parseInt(raw.trim()); return p >= 1 && p <= 65535 ? p : def; }
        catch (Exception ignored) { return def; }
    }

    private Button alertStatus;
    @Override void alertStatusChanged(boolean enabled) {
        if (alertStatus != null) alertStatus.setText(Ui.t(enabled ? "alertsOn" : "alertsOff"));
    }

    private void notificationsSetup(boolean fromSettings) {
        start("notifications");
        LinearLayout backRow = group(page, true);
        button(backRow, "‹", false, () -> { if (fromSettings) enter(); else login(false, "", true); });
        gap(page, 14);
        text(page, Ui.t("notifications"), 28, INK, true);
        gap(page, 6);
        alertStatus = button(page, "", false, this::alertOptions);
        alertStatusChanged(AppAlerts.enabled(this));
        gap(page, 12);
        text(page, Ui.t("alertTiming"), 14, MUTED, false);
        gap(page, 14);

        final String[] selected = {sessionStore.readSyncMode()};
        TextView hint = text(page, "", 13, MUTED, false);
        LinearLayout cardHolder = group(page, false);

        Runnable[] redraw = new Runnable[1];
        redraw[0] = () -> {
            cardHolder.removeAllViews();
            String[][] opts = {
                {"push", Ui.t("quickSync"), Ui.t("every15Seconds")},
                {"fetch", Ui.t("regularSync"), Ui.t("everyMinute")},
                {"manual", Ui.t("manual"), Ui.t("manualRefresh")},
            };
            for (String[] opt : opts) {
                boolean activeOpt = opt[0].equals(selected[0]);
                LinearLayout card = group(cardHolder, true);
                card.setPadding(d(16), d(14), d(16), d(14));
                card.setBackground(outlined(WHITE, activeOpt ? BLUE : 0xffdde5f2, 14));
                LinearLayout col = group(card, false); stretch(col);
                text(col, opt[1], 16, INK, true);
                text(col, opt[2], 12, MUTED, false);
                text(card, activeOpt ? "◉" : "○", 20, activeOpt ? BLUE : MUTED, true);
                card.setOnClickListener(v -> { selected[0] = opt[0]; redraw[0].run(); });
                gap(cardHolder, 10);
            }
            if ("manual".equals(selected[0])) {
                hint.setText(Ui.t("mailSyncsOnlyWhenYouRefresh"));
            } else if ("fetch".equals(selected[0])) {
                hint.setText(Ui.t("checksForNewMailEveryMinute"));
            } else {
                hint.setText(Ui.t("check15Hint"));
            }
        };
        page.removeView(hint);
        redraw[0].run();
        page.addView(hint);
        gap(page, 22);

        Button another = button(page, Ui.t("addAnotherAccount"), false, () -> {
            sessionStore.saveSyncMode(selected[0]);
            login(false, "", true);
        });
        another.setBackground(outlined(WHITE, BLUE, 14));
        gap(page, 10);
        button(page, Ui.t("finishSetup"), true, () -> {
            sessionStore.saveSyncMode(selected[0]);
            sessionStore.setSetupCompleted(true);
            scheduleSyncTick();
            enter();
        });
    }

    private void enter() {
        loggedIn = true;
        scheduleSyncTick();
        inbox();
        load(account, "INBOX", "", 1, false);
    }
    private void reset() {
        loggedIn = false; account = email = search = ""; folder = "INBOX"; number = 1;
        messages = new JSONArray(); boxes = new JSONArray(); folders = new JSONArray();
        total = offset = 0; files.clear(); fileList = null; discardDraft = null;
        login(false, "", true);
    }

    private static final class Listing {
        JSONArray boxes, dirs = new JSONArray(), rows = new JSONArray();
        String id = "", address = "", path, query;
        int count, page;
        String warning;
    }
    private void load(String id, String path, String query, int pageNo, boolean quiet) {
        run(quiet, () -> {
            Listing x = new Listing();
            x.boxes = client.accounts(); x.path = path; x.query = query; x.page = pageNo;
            if (x.boxes.length() == 0) return x;
            JSONObject selected = x.boxes.getJSONObject(0);
            for (int i = 0; i < x.boxes.length(); i++) {
                JSONObject box = x.boxes.getJSONObject(i);
                if (box.optString("accountId").equals(id)) { selected = box; break; }
            }
            x.id = selected.optString("accountId"); x.address = selected.getString("email");
            if (!x.id.equals(id) || (!email.isEmpty() && !email.equals(x.address))) {
                x.path = "INBOX"; x.query = ""; x.page = 1;
            }
            try {
                x.dirs = array(client.folders(x.id), "folders");
                JSONObject result = client.messages(x.id, x.path, x.query, x.page, 25);
                x.rows = array(result, "messages");
                if ("INBOX".equalsIgnoreCase(x.path) && x.page == 1 && x.query.isEmpty())
                    AppAlerts.observe(this, false, x.id + ":" + x.address, result.optJSONArray("messages"));
                x.count = result.optInt("total", x.rows.length());
            } catch (Problem ex) {
                if (ex.expired) throw ex;
                x.warning = ex.getMessage();
            }
            return x;
        }, x -> {
            boxes = x.boxes;
            if (quiet && x.address.equals(email) && x.id.equals(account) && !email.isEmpty()) {
                if (x.warning != null) { error(x.warning); return; }
                if (x.rows.toString().equals(messages.toString()) && x.dirs.toString().equals(folders.toString())
                    && total == x.count) return;
            }
            folders = x.dirs; messages = x.rows; total = x.count;
            account = x.id; email = x.address; folder = x.path; search = x.query; number = x.page;
            offset = 0; inbox();
            if (x.warning != null) error(x.warning);
        });
    }
    private String folderName(JSONObject f) {
        String path = f.optString("path");
        if ("INBOX".equalsIgnoreCase(path)) return Ui.t("inbox");
        switch (f.optString("role")) {
            case "sent": return Ui.t("sent");
            case "drafts": return Ui.t("drafts");
            case "trash": return Ui.t("trash");
            case "archive": return Ui.t("archive");
            case "junk": return Ui.t("spam");
            default: return f.optString("displayName", path);
        }
    }
    private void selectBox() {
        JSONArray shown = boxes;
        String[] names = new String[shown.length()];
        for (int i=0; i<names.length; ++i) names[i] = shown.optJSONObject(i).optString("email");
        new AlertDialog.Builder(this).setTitle(Ui.t("mailboxes")).setItems(names, (dlg, i) ->
            load(shown.optJSONObject(i).optString("accountId"), "INBOX", "", 1, false)).show();
    }
    private void selectFolder() {
        JSONArray shown = folders;
        String[] names = new String[shown.length()];
        for (int i=0; i<names.length; ++i) names[i] = folderName(shown.optJSONObject(i));
        new AlertDialog.Builder(this).setTitle(Ui.t("folders")).setItems(names, (dlg, i) ->
            load(account, shown.optJSONObject(i).optString("path"), "", 1, false)).show();
    }
    private void menu() {
        ArrayList<String> actions = new ArrayList<>();
        actions.add("refreshMail");
        actions.add("search");
        actions.add("addMailboxIcon");
        actions.add("notificationsAndSync");
        if (MailClient.isDirectId(account)) {
            actions.add("nameAndSignature");
            actions.add("removeThisMailbox");
        }
        actions.add("checkForAppUpdates");
        actions.add("signOutOfAccount");
        String[] arr = new String[actions.size()];
        for (int index = 0; index < arr.length; index++) arr[index] = Ui.t(actions.get(index));
        new AlertDialog.Builder(this).setTitle("Mail Bebest " + version).setItems(arr, (dlg, i) -> {
            String picked = actions.get(i);
            if (picked.equals("refreshMail")) load(account, folder, search, number, false);
            else if (picked.equals("search")) {
                EditText term = new EditText(this); term.setText(search); term.setHint(Ui.t("subjectOrSender"));
                term.setSingleLine();
                new AlertDialog.Builder(this).setTitle(Ui.t("searchMailTitle")).setView(term)
                    .setPositiveButton(Ui.t("search"), (a,b) -> load(account, folder, term.getText().toString().trim(), 1, false))
                    .setNegativeButton(Ui.t("cancel"), null).show();
            } else if (picked.equals("addMailboxIcon")) login(false, "", true);
            else if (picked.equals("notificationsAndSync")) notificationsSetup(true);
            else if (picked.equals("nameAndSignature")) {
                DirectMail.AccountConfig current = client.sender(account);
                if (current != null) senderPage(current, client.isSaved(account), true);
            }
            else if (picked.equals("removeThisMailbox")) {
                new AlertDialog.Builder(this).setMessage(Ui.t("removePrefix") + email + Ui.t("removeSuffix"))
                    .setNegativeButton(Ui.t("no"), null)
                    .setPositiveButton(Ui.t("yes"), (a,b) -> run(false, () -> { client.removeDirectAccount(account); return true; }, ok -> {
                        account = "";
                        if (!client.hasAnyAccount()) reset(); else enter();
                    })).show();
            } else if (picked.equals("checkForAppUpdates")) ApkUpdater.options(this);
            else if (picked.equals("signOutOfAccount")) run(false, () -> { client.logout(); AppAlerts.clearMail(this); return true; }, ok -> reset());
        }).show();
    }
    private String who(JSONObject msg, String key, boolean address) {
        JSONObject person = array(msg, key).optJSONObject(0);
        if (person == null) return "";
        String name = person.optString("name");
        return address || name.isEmpty() ? person.optString("address") : name;
    }
    private String date(JSONObject msg, boolean full) {
        try {
            ZonedDateTime date = Instant.parse(msg.getString("dateIso")).atZone(ZoneId.systemDefault());
            String pattern = full ? "dd.MM.yyyy  HH:mm" : date.toLocalDate().equals(LocalDate.now()) ? "HH:mm" : "dd.MM.yy";
            return date.format(DateTimeFormatter.ofPattern(pattern));
        } catch (Exception e) { return ""; }
    }
    private void inbox() {
        discardDraft = null; files.clear(); fileList = null;
        start("list"); brand(page);
        if (email.isEmpty()) {
            title(page, Ui.t("mailbox"));
            gap(page, 12);
            text(page, Ui.t("mailboxesAddedByYouOrYour"), 15, MUTED, false);
            gap(page, 18); button(page, Ui.t("refresh"), true, () -> load("", "INBOX", "", 1, false));
            gap(page, 10); button(page, Ui.t("addMailboxIcon"), false, () -> login(false, "", true));
            return;
        }
        LinearLayout acctRow = group(page, true);
        Button boxBtn = button(acctRow, email + (boxes.length() > 1 ? "   ▾" : ""), false, this::selectBox);
        stretch(boxBtn);
        acctRow.addView(new Space(this), d(8), 1);
        button(acctRow, "＋", false, () -> login(false, "", true));
        gap(page, 14);
        String label = Ui.t("inbox"), key = "from";
        for (int i=0; i<folders.length(); ++i) {
            JSONObject f = folders.optJSONObject(i);
            if (folder.equals(f.optString("path"))) {
                label = folderName(f);
                if ("sent".equals(f.optString("role"))) key = "to";
            }
        }
        LinearLayout heading = group(page, true);
        TextView name = title(heading, label + " ▾");
        name.setMinHeight(d(48)); name.setGravity(Gravity.CENTER_VERTICAL);
        name.setOnClickListener(v -> { if (!busy) selectFolder(); });
        stretch(name);
        button(heading, Ui.t("compose"), true, () -> compose(null, false));
        gap(page, 8);
        if (!search.isEmpty()) button(page, search + "    ×", false, () -> load(account, folder, "", 1, false));
        if (messages.length() == 0) { gap(page, 24); text(page, Ui.t("noMessages"), 16, MUTED, false); }
        for (int i=0; i<messages.length(); ++i) {
            JSONObject mail = messages.optJSONObject(i);
            String sender = who(mail, key, false);
            boolean unread = !mail.optBoolean("seen");
            gap(page, 6);
            LinearLayout tile = group(page, true); tile.setPadding(d(12), d(14), d(12), d(14));
            tile.setBackground(shape(WHITE, 16));
            TextView icon = text(tile, sender.isEmpty() ? "@" : sender.substring(0, sender.offsetByCodePoints(0, 1)), 17, BLUE, true);
            icon.setGravity(Gravity.CENTER); icon.setBackground(shape(TINT, 20));
            icon.setLayoutParams(new LinearLayout.LayoutParams(d(40),d(40)));
            LinearLayout info = group(tile, false); stretch(info); info.setPadding(d(11),0,0,0);
            LinearLayout top = group(info, true);
            TextView author = text(top, sender, 15, INK, unread); stretch(author);
            author.setSingleLine(); author.setEllipsize(TextUtils.TruncateAt.END);
            text(top, "  " + date(mail, false), 12, unread ? BLUE : MUTED, unread);
            gap(info, 4);
            TextView subject = text(info, (mail.optBoolean("flagged") ? "★  " : "") + mail.optString("subject"), 14, unread ? INK : MUTED, unread);
            subject.setMaxLines(2); subject.setEllipsize(TextUtils.TruncateAt.END);
            tile.setOnClickListener(v -> { if (!busy) open(mail); });
        }
        gap(page, 14);
        LinearLayout nav = group(page, true);
        if (number > 1) button(nav, "‹", false, () -> load(account, folder, search, number - 1, false));
        TextView count = text(nav, total == 0 ? "" : (number-1)*25+1 + "–" + ((number-1)*25+messages.length()) + " / " + total, 13, MUTED, false);
        stretch(count); count.setGravity(Gravity.CENTER);
        if (number*25 < total) button(nav, "›", false, () -> load(account, folder, search, number + 1, false));
        if (offset > 0) scroll.post(() -> scroll.scrollTo(0, offset));
    }
    private void open(JSONObject row) {
        offset = scroll.getScrollY();
        run(false, () -> client.openMessage(account, folder, row.getLong("uid"), true), mail -> {
            try { row.put("seen", true); } catch (JSONException ignored) {}
            reader(mail, row);
        });
    }
    private void reader(JSONObject m, JSONObject row) {
        start("read");
        LinearLayout bar = group(page, true);
        button(bar, Ui.t("mailBack"), false, this::goBack);
        TextView when = text(bar, date(m,true), 13, MUTED, false); stretch(when); when.setGravity(Gravity.CENTER);
        boolean marked = m.optBoolean("flagged");
        Button star = button(bar, marked ? "★" : "☆", false, () ->
            run(false, () -> {
                client.setFlags(account, folder, m.getLong("uid"), null, !marked);
                m.put("flagged", !marked); row.put("flagged", !marked); return true;
            }, ok -> reader(m,row)));
        star.setContentDescription(Ui.t("star"));
        gap(page, 20);
        text(page, m.optString("subject"), 22, INK, true);
        gap(page, 14); text(page, who(m,"from",false), 16, INK, true);
        text(page, who(m,"from",true), 14, MUTED, false).setTextIsSelectable(true);
        text(page, Ui.t("toPrefix") + who(m,"to",true), 14, MUTED, false);
        gap(page, 16);
        LinearLayout actions = group(page,true);
        stretch(button(actions, Ui.t("reply"), true, () -> compose(m, true)));
        actions.addView(new Space(this), d(8), 1);
        stretch(button(actions, Ui.t("forward"), false, () -> compose(m, false)));
        JSONArray attachments = array(m,"attachments");
        for (int i=0; i<attachments.length(); ++i) {
            JSONObject a = attachments.optJSONObject(i);
            if (a.optBoolean("inline")) continue;
            gap(page, 10);
            button(page, "↓  " + a.optString("filename"), false, () -> {
                downloadIndex = a.optInt("index"); downloadUid = m.optLong("uid");
                pick(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, new File(a.optString("filename")).getName()), SAVE_FILE);
            });
        }
        gap(page, 16);
        TextView body = text(page, m.optString("text"), 16, INK, false);
        body.setBackground(shape(WHITE, 16)); body.setPadding(d(16), d(16), d(16), d(16));
        body.setLayoutParams(new LinearLayout.LayoutParams(-1, -2)); body.setLineSpacing(d(3),1);
        body.setTextIsSelectable(true);
    }

    private void compose(JSONObject original, boolean reply) {
        start("compose"); files.clear();
        LinearLayout bar = group(page,true);
        button(bar, "‹", false, this::goBack);
        TextView label = title(bar, Ui.t("composeTitle")); stretch(label);
        gap(page, 12); text(page, email, 14, BLUE, true); gap(page, 12);
        EditText to = field(page, Ui.t("to"), InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        gap(page, 8);
        EditText cc = field(page, Ui.t("cc"), InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        gap(page, 8); EditText subject = field(page, Ui.t("subject"), InputType.TYPE_CLASS_TEXT);
        subject.setFilters(new InputFilter[]{new InputFilter.LengthFilter(300)});
        gap(page, 8); EditText body = field(page, Ui.t("message"), InputType.TYPE_CLASS_TEXT);
        body.setSingleLine(false); body.setMinLines(8); body.setGravity(Gravity.TOP);
        body.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        body.setFilters(new InputFilter[]{new InputFilter.LengthFilter(100000)});
        String signature = client.signatureFor(account);
        body.setText(signature); body.setSelection(0);
        if (original != null) {
            if (reply) {
                String target = who(original, "replyTo", true);
                to.setText(target.isEmpty() ? who(original,"from", true) : target);
            }
            subject.setText((reply ? "Re: " : "Fwd: ") + original.optString("subject"));
            body.setText(signature + "\n\n—— " + who(original,"from",false) + " ——\n> " + original.optString("text").replace("\n","\n> "));
            body.setSelection(0);
        }
        String initialTo = to.getText().toString(), initialSubject = subject.getText().toString(), initialBody = body.getText().toString();
        discardDraft = () -> {
            if (files.isEmpty() && initialTo.contentEquals(to.getText()) && initialSubject.contentEquals(subject.getText())
                && initialBody.contentEquals(body.getText()) && cc.length() == 0) { inbox(); return; }
            new AlertDialog.Builder(this).setMessage(Ui.t("closeWithoutSending"))
                .setNegativeButton(Ui.t("keepWriting"), null).setPositiveButton(Ui.t("close"), (a,b) -> inbox()).show();
        };
        fileList = group(page, false);
        gap(page, 10);
        button(page, Ui.t("attachMobile"), false, () -> {
            if (files.size() >= 10) { error(Ui.t("youCanAttachUpTo10")); return; }
            pick(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), ADD_FILE);
        });
        button(bar, Ui.t("send"), true, () -> {
            String recipient = to.getText().toString().trim(), copy = cc.getText().toString().trim();
            String name = subject.getText().toString().trim(), content = body.getText().toString();
            if (recipient.isEmpty() || name.isEmpty() || content.trim().isEmpty() || content.trim().equals(signature.trim())) {
                error(Ui.t("enterARecipientSubjectAndMessage")); return;
            }
            sending = true;
            run(false, () -> {
                JSONObject msg = new JSONObject().put("to", recipient).put("cc", copy).put("subject", name).put("text",content);
                if (reply) msg.put("inReplyTo", original.optString("messageId"));
                JSONArray attached = new JSONArray();
                int left = 8 * 1024 * 1024;
                for (Uri file : files) {
                    byte[] data = readLimited(getContentResolver().openInputStream(file), left);
                    if (data.length == 0) throw new Problem(Ui.t("attachmentIsEmpty"));
                    left -= data.length;
                    attached.put(new JSONObject().put("filename", filename(file))
                        .put("dataBase64", android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP)));
                }
                client.send(account, email, msg.put("attachments", attached));
                return true;
            }, ok -> {
                sending = false; inbox();
                Toast.makeText(this,Ui.t("messageSent"), Toast.LENGTH_SHORT).show();
            });
        });
    }
    private String filename(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME},null,null,null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return new File(c.getString(0)).getName();
        } catch (Exception ignored) {}
        return "attachment";
    }
    private void pick(Intent intent, int code) {
        try { startActivityForResult(intent, code); }
        catch (ActivityNotFoundException e) { error(Ui.t("fileSelectionIsUnavailable")); }
    }
    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (result != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        if (code == PM_CONSENT && "mailbebest".equals(uri.getScheme())) {
            handleBrowserCallback(uri);
            return;
        }
        if (!"content".equals(uri.getScheme())) return;
        if (code == ADD_FILE && screen.equals("compose") && !files.contains(uri)) {
            files.add(uri);
            Button chip = button(fileList, filename(uri) + "    ×", false, () -> {});
            chip.setOnClickListener(v -> { if (!busy) { files.remove(uri); fileList.removeView(v); } });
        } else if (code == SAVE_FILE && screen.equals("read")) {
            run(false, () -> {
                byte[] bytes = client.downloadAttachment(account, folder, downloadUid, downloadIndex);
                try (OutputStream out = getContentResolver().openOutputStream(uri,"wt")) {
                    if (out == null) throw new IOException();
                    out.write(bytes);
                }
                return true;
            }, ok -> Toast.makeText(this, Ui.t("fileSaved"), Toast.LENGTH_SHORT).show());
        }
    }
}
