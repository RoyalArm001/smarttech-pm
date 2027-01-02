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

public final class MailActivity extends Activity {
    private static final int BLUE = 0xff215be4, INK = 0xff142340, MUTED = 0xff536785,
        BG = 0xfff3f6fc, TINT = 0xffe3edff, WHITE = Color.WHITE;
    private static final int ADD_FILE = 41, SAVE_FILE = 42, PM_CONSENT = 43;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private SessionStore sessionStore;
    private MailClient client;
    private final ExecutorService updateWorker = Executors.newSingleThreadExecutor();
    private String version;
    private int versionCode;
    private Button updateBanner;
    private MailUpdate available;
    private long nextCheck;
    private boolean checking, requestedCheck;
    private FrameLayout root;
    private LinearLayout page;
    private ProgressBar progress;
    private ScrollView scroll;
    private TextView notice;
    private String screen = "", account = "", email = "", folder = "INBOX", search = "";
    private JSONArray boxes = new JSONArray(), folders = new JSONArray(), messages = new JSONArray();
    private int number = 1, total, offset;
    private boolean busy, sending, active, closed, loggedIn;
    private boolean loginManualTab = false, manualExpanded = false;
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
            checkUpdate(false);
            if (loggedIn && hasWindowFocus() && screen.equals("list") && !busy && scroll.getScrollY() == 0)
                load(account, folder, search, number, true);
            long delay = syncDelayMs();
            if (delay > 0) main.postDelayed(this, delay);
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            android.content.pm.PackageInfo app = getPackageManager().getPackageInfo(getPackageName(), 0);
            version = "V" + app.versionName;
            versionCode = app.versionCode;
        } catch (android.content.pm.PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
        sessionStore = new SessionStore(getApplicationContext());
        client = new MailClient(sessionStore, MailClient::https);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::goBack);
        start("startup");
        brand(page);
        final Uri initialCallback = getIntent() != null ? getIntent().getData() : null;
        run(false, client::restore, remembered -> {
            if (initialCallback != null && "mailbebest".equalsIgnoreCase(initialCallback.getScheme())) {
                handleBrowserCallback(initialCallback);
            } else if (remembered) {
                enter();
            } else {
                login(false, "", true);
            }
        });
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Uri data = intent != null ? intent.getData() : null;
        if (data != null && "mailbebest".equalsIgnoreCase(data.getScheme())) {
            handleBrowserCallback(data);
        }
    }

    private void handleBrowserCallback(Uri uri) {
        if (!"callback".equalsIgnoreCase(uri.getHost())) return;
        String code = uri.getQueryParameter("code");
        String state = uri.getQueryParameter("state");
        if (code == null || code.isEmpty()) return;
        setIntent(new Intent(this, MailActivity.class));
        run(false, () -> client.completeBrowserAuth(code, state), ok -> {
            if (!sessionStore.isSetupCompleted()) notificationsSetup(false);
            else enter();
        });
    }

    @Override protected void onResume() {
        super.onResume();
        active = true;
        checkUpdate(false);
        scheduleSyncTick();
    }
    @Override protected void onPause() { active = false; main.removeCallbacks(refresh); super.onPause(); }
    @Override protected void onDestroy() {
        closed = true;
        main.removeCallbacksAndMessages(null);
        worker.shutdown();
        updateWorker.shutdownNow();
        super.onDestroy();
    }
    @Override public void onBackPressed() { goBack(); }
    private void goBack() {
        if (busy) return;
        switch (screen) {
            case "compose": discardDraft.run(); break;
            case "read": inbox(); break;
            case "mfa": login(false, "", true); break;
            case "notifications":
                if (loggedIn) inbox();
                else login(false, "", true);
                break;
            case "login":
                if (loggedIn || client.hasAnyAccount()) enter();
                else finish();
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
                if (expired) client.clear();
                main.post(() -> {
                    if (closed) return;
                    busy = false;
                    progress.setVisibility(View.INVISIBLE);
                    String text = e instanceof Problem ? e.getMessage() :
                        sending ? "Ստուգեք ուղարկված նամակները՝ կրկնակի ուղարկելուց խուսափելու համար։" :
                        "Կապը չհաջողվեց։ Փորձեք նորից։";
                    if (sending) setEditable(page, true);
                    sending = false;
                    if (expired) reset();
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
        b.setOnClickListener(v -> { if (!busy) click.run(); });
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
        ArrayAdapter<String> ad = new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, new String[]{"tls", "starttls", "plain"});
        s.setAdapter(ad);
        int idx = "starttls".equalsIgnoreCase(selectedSec) ? 1 : ("plain".equalsIgnoreCase(selectedSec) ? 2 : 0);
        s.setSelection(idx);
        s.setBackground(shape(WHITE, 12));
        s.setMinimumHeight(d(48));
        p.addView(s, -2, -2);
        return s;
    }
    private void start(String name) {
        ((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(root.getWindowToken(), 0);
        screen = name;
        root.removeAllViews();
        LinearLayout body = group(null, false);
        root.addView(body, -1, -1);
        body.addView(PmActivity.tabs(this, false), -1, -2);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setIndeterminate(true); progress.setVisibility(View.INVISIBLE); body.addView(progress, -1, d(4));
        notice = text(body, "", 14, 0xff9e3026, false);
        notice.setPadding(d(16), d(8), d(16), d(8)); notice.setVisibility(View.GONE);
        updateBanner = button(body, "", false, this::offerUpdate);
        showUpdateBanner();
        scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        body.addView(scroll, -1, -1);
        page = group(null, false);
        page.setPadding(d(16), d(12), d(16), d(24));
        scroll.addView(page, -1, -2);
    }
    private void brand(LinearLayout host) {
        LinearLayout row = group(host, true);
        ImageView logo = new ImageView(this); logo.setImageResource(R.drawable.mail);
        row.addView(logo, d(38), d(38));
        TextView label = title(row, "  Mail Bebest"); stretch(label);
        if (loggedIn) {
            Button more = button(row, "•••", false, this::menu);
            more.setContentDescription("Փոստի ընտրացանկ");
        }
        gap(host, 14);
    }

    private void login(boolean mfa, String address, boolean save) {
        start(mfa ? "mfa" : "login");
        if (!client.hasAnyAccount()) page.setGravity(Gravity.CENTER_VERTICAL);
        if (client.hasAnyAccount() && !mfa) {
            button(page, "‹  Վերադառնալ փոստարկղ", false, this::enter);
            gap(page, 12);
        }
        brand(page);
        title(page, mfa ? "Երկքայլ հաստատում" : "Մուտք");
        gap(page, 6);
        text(page, mfa ? "Մուտքագրեք հաստատման կոդը։" : "Մտեք bebest.am-ով կամ ավելացրեք փոստարկղը ձեռքով։", 14, MUTED, false);
        gap(page, 16);

        if (!mfa) {
            LinearLayout tabs = group(page, true);
            tabs.setBackground(shape(WHITE, 14));
            tabs.setPadding(d(4), d(4), d(4), d(4));
            Button b1 = button(tabs, "🌐 bebest.am", !loginManualTab, () -> { loginManualTab = false; login(false, address, save); });
            stretch(b1);
            tabs.addView(new Space(this), d(6), 1);
            Button b2 = button(tabs, "✉ Ձեռքով", loginManualTab, () -> { loginManualTab = true; login(false, address, save); });
            stretch(b2);
            gap(page, 16);
        }

        if (!mfa && loginManualTab) {
            EditText mEmail = field(page, "Էլ․ փոստի հասցե", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
            gap(page, 8);
            EditText mPass = field(page, "Փոստի գաղտնաբառ", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            gap(page, 8);
            EditText mName = field(page, "Ցուցադրվող անուն (ըստ ցանկության)", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PERSON_NAME);
            gap(page, 10);

            CheckBox autoCfg = new CheckBox(this);
            autoCfg.setText("Ավտոմատ գտնել սերվերները");
            autoCfg.setTextColor(INK);
            autoCfg.setChecked(true);
            page.addView(autoCfg);

            TextView srvSummary = text(page, "IMAP: 993 (TLS) · SMTP: 465 (TLS)", 12, MUTED, false);
            srvSummary.setPadding(d(4), d(2), d(4), d(8));

            LinearLayout advPanel = group(page, false);
            advPanel.setVisibility(manualExpanded ? View.VISIBLE : View.GONE);
            EditText imapHost = field(advPanel, "IMAP սերվեր", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            gap(advPanel, 6);
            LinearLayout imapRow = group(advPanel, true);
            EditText imapPort = field(imapRow, "Պորտ", InputType.TYPE_CLASS_NUMBER); imapPort.setText("993"); stretch(imapPort);
            imapRow.addView(new Space(this), d(8), 1);
            Spinner imapSec = secSpinner(imapRow, "tls");
            gap(advPanel, 8);
            EditText smtpHost = field(advPanel, "SMTP սերվեր", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            gap(advPanel, 6);
            LinearLayout smtpRow = group(advPanel, true);
            EditText smtpPort = field(smtpRow, "Պորտ", InputType.TYPE_CLASS_NUMBER); smtpPort.setText("465"); stretch(smtpPort);
            smtpRow.addView(new Space(this), d(8), 1);
            Spinner smtpSec = secSpinner(smtpRow, "tls");
            gap(advPanel, 8);
            EditText customUser = field(advPanel, "Մուտքանուն (եթե տարբեր է)", InputType.TYPE_CLASS_TEXT);
            gap(advPanel, 6);

            button(page, manualExpanded ? "Թաքցնել սերվերները ▴" : "Սերվերի կարգավորումներ ▾", false, () -> {
                manualExpanded = !manualExpanded;
                advPanel.setVisibility(manualExpanded ? View.VISIBLE : View.GONE);
            });

            Runnable updateGuess = () -> {
                DirectMail.ServerProfile g = DirectMail.guess(mEmail.getText().toString().trim());
                if (autoCfg.isChecked() && !g.imapHost.isEmpty()) {
                    imapHost.setText(g.imapHost); imapPort.setText(String.valueOf(g.imapPort));
                    smtpHost.setText(g.smtpHost); smtpPort.setText(String.valueOf(g.smtpPort));
                    imapSec.setSelection("starttls".equals(g.imapSecurity) ? 1 : 0);
                    smtpSec.setSelection("starttls".equals(g.smtpSecurity) ? 1 : 0);
                }
                srvSummary.setText(g.imapHost.isEmpty()
                    ? "Մուտքագրեք հասցեն՝ սերվերները հայտնաբերելու համար"
                    : "IMAP: " + g.imapHost + ":" + g.imapPort + " · SMTP: " + g.smtpHost + ":" + g.smtpPort);
            };
            mEmail.addTextChangedListener(new TextWatcher() {
                public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
                public void onTextChanged(CharSequence s, int a, int b, int c) { updateGuess.run(); }
                public void afterTextChanged(Editable s) {}
            });
            autoCfg.setOnCheckedChangeListener((b, chk) -> {
                updateGuess.run();
                if (!chk && !manualExpanded) { manualExpanded = true; advPanel.setVisibility(View.VISIBLE); }
            });

            gap(page, 6);
            CheckBox remember = new CheckBox(this);
            remember.setText("Հիշել այս սարքում"); remember.setTextColor(INK); remember.setChecked(save);
            page.addView(remember);
            gap(page, 12);
            button(page, "Ստուգել և միացնել փոստարկղը", true, () -> {
                String em = mEmail.getText().toString().trim().toLowerCase(java.util.Locale.ROOT);
                String pw = mPass.getText().toString();
                if (!em.contains("@") || pw.isEmpty()) { error("Լրացրեք վավեր էլ․ փոստ և գաղտնաբառ։"); return; }
                boolean persist = remember.isChecked();
                boolean useAuto = autoCfg.isChecked();
                String dn = mName.getText().toString().trim();
                String cu = customUser.getText().toString().trim();
                String ih = imapHost.getText().toString().trim(), sh = smtpHost.getText().toString().trim();
                int ip = parsePort(imapPort.getText().toString(), 993), sp = parsePort(smtpPort.getText().toString(), 465);
                String isec = String.valueOf(imapSec.getSelectedItem()), ssec = String.valueOf(smtpSec.getSelectedItem());
                run(false, () -> {
                    DirectMail.ServerProfile p = useAuto
                        ? DirectMail.discover(em, true)
                        : new DirectMail.ServerProfile(em, ih, ip, isec, sh, sp, ssec);
                    return client.addDirectAccount(new DirectMail.AccountConfig(
                        "", em, dn, cu, pw, p.imapHost, p.imapPort, p.imapSecurity, p.smtpHost, p.smtpPort, p.smtpSecurity), persist);
                }, added -> {
                    mPass.setText("");
                    account = added.id;
                    if (!sessionStore.isSetupCompleted()) notificationsSetup(false);
                    else enter();
                });
            });
            gap(page, 20); text(page, "bebest.am    ·    Android " + version, 13, MUTED, false);
            return;
        }

        if (!mfa) {
            button(page, "Մուտք Bebest PM-ի հաշվով", true, () -> {
                try {
                    String authUrl = client.startBrowserAuth(true);
                    startActivityForResult(new Intent(this, PmActivity.class)
                        .putExtra("authorize", authUrl), PM_CONSENT);
                } catch (Exception ex) {
                    error("Չհաջողվեց բացել դիտարկիչը։ Փորձեք գաղտնաբառով։");
                }
            });
            gap(page, 12);
            TextView orText = text(page, "կամ մուտքագրեք bebest.am տվյալները այստեղ", 12, MUTED, false);
            orText.setGravity(Gravity.CENTER);
            gap(page, 10);
        }

        EditText user = field(page, "Աշխատանքային էլ․ հասցե", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        user.setText(address); user.setEnabled(!mfa); gap(page, 10);
        EditText secret = field(page, mfa ? "Հաստատման կոդ" : "Smart Tech PM-ի գաղտնաբառ",
            mfa ? InputType.TYPE_CLASS_NUMBER : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        gap(page, 8);
        CheckBox remember = new CheckBox(this);
        remember.setText("Հիշել այս սարքում"); remember.setTextColor(INK); remember.setChecked(save);
        page.addView(remember); gap(page, 12);
        button(page, mfa ? "Հաստատել" : "Մուտք գործել", !mfa ? false : true, () -> {
            String addr = user.getText().toString().trim(), value = secret.getText().toString();
            if (addr.isEmpty() || value.trim().isEmpty()) { error("Լրացրեք բոլոր դաշտերը։"); return; }
            boolean persist = remember.isChecked();
            secret.setText("");
            run(false, () -> client.login(addr, mfa ? "" : value, mfa ? value.trim() : "", persist), ok -> {
                if (ok) {
                    if (!sessionStore.isSetupCompleted()) notificationsSetup(false);
                    else enter();
                } else login(true, addr, persist);
            });
        });
        if (mfa) { gap(page, 10); button(page, "Վերադառնալ", false, this::goBack); }
        gap(page, 20); text(page, "bebest.am    ·    Android " + version, 13, MUTED, false);
    }

    private static int parsePort(String raw, int def) {
        try { int p = Integer.parseInt(raw.trim()); return p >= 1 && p <= 65535 ? p : def; }
        catch (Exception ignored) { return def; }
    }

    private void notificationsSetup(boolean fromSettings) {
        start("notifications");
        LinearLayout backRow = group(page, true);
        button(backRow, "‹", false, () -> { if (fromSettings) enter(); else login(false, "", true); });
        gap(page, 14);
        text(page, "Ծանուցումներ", 28, INK, true);
        gap(page, 6);
        text(page, "Ընտրեք, թե ինչպես եք ցանկանում ստանալ նոր նամակների ծանուցումները։", 14, MUTED, false);
        gap(page, 14);

        final String[] selected = {sessionStore.readSyncMode()};
        TextView hint = text(page, "", 13, MUTED, false);
        LinearLayout cardHolder = group(page, false);

        Runnable[] redraw = new Runnable[1];
        redraw[0] = () -> {
            cardHolder.removeAllViews();
            String[][] opts = {
                {"push", "Direct Push", "Ակնթարթային ստուգում (15 վրկ)"},
                {"fetch", "Frequent Fetch", "Հաճախակի ստուգում (1 րոպե)"},
                {"manual", "Manual", "Ձեռքով թարմացում"},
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
                hint.setText("Ձեռքով ռեժիմում փոստարկղը չի համաժամացվի, մինչև ինքներդ չթարմացնեք");
            } else if ("fetch".equals(selected[0])) {
                hint.setText("Frequent Fetch ռեժիմում նոր նամակները ստուգվում են ամեն 1 րոպեն մեկ։");
            } else {
                hint.setText("Direct Push ռեժիմում նոր նամակները ստուգվում են ամեն 15 վրկ-ը մեկ։");
            }
        };
        page.removeView(hint);
        redraw[0].run();
        page.addView(hint);
        gap(page, 22);

        Button another = button(page, "Ավելացնել ևս մեկ հաշիվ", false, () -> {
            sessionStore.saveSyncMode(selected[0]);
            login(false, "", true);
        });
        another.setBackground(outlined(WHITE, BLUE, 14));
        gap(page, 10);
        button(page, "Ավարտել կարգավորումը", true, () -> {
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
        if ("INBOX".equalsIgnoreCase(path)) return "Մուտքային";
        switch (f.optString("role")) {
            case "sent": return "Ուղարկված";
            case "drafts": return "Սևագրեր";
            case "trash": return "Աղբարկղ";
            case "archive": return "Արխիվ";
            case "junk": return "Սպամ";
            default: return f.optString("displayName", path);
        }
    }
    private void selectBox() {
        JSONArray shown = boxes;
        String[] names = new String[shown.length()];
        for (int i=0; i<names.length; ++i) names[i] = shown.optJSONObject(i).optString("email");
        new AlertDialog.Builder(this).setTitle("Փոստարկղեր").setItems(names, (dlg, i) ->
            load(shown.optJSONObject(i).optString("accountId"), "INBOX", "", 1, false)).show();
    }
    private void selectFolder() {
        JSONArray shown = folders;
        String[] names = new String[shown.length()];
        for (int i=0; i<names.length; ++i) names[i] = folderName(shown.optJSONObject(i));
        new AlertDialog.Builder(this).setTitle("Թղթապանակներ").setItems(names, (dlg, i) ->
            load(account, shown.optJSONObject(i).optString("path"), "", 1, false)).show();
    }
    private void checkUpdate(boolean manual) {
        if (closed || (!manual && SystemClock.elapsedRealtime() < nextCheck)) return;
        requestedCheck |= manual;
        if (checking) return;
        checking = true;
        updateWorker.execute(() -> {
            try {
                MailUpdate found = MailUpdate.check(getPackageName(), versionCode);
                main.post(() -> finishUpdateCheck(found, true));
            } catch (Exception unavailable) {
                main.post(() -> finishUpdateCheck(null, false));
            }
        });
    }
    private void finishUpdateCheck(MailUpdate found, boolean success) {
        if (closed) return;
        checking = false;
        nextCheck = SystemClock.elapsedRealtime() + (success ? 360 : 30) * 60000L;
        if (success) available = found;
        showUpdateBanner();
        if (requestedCheck && active) {
            if (found != null) offerUpdate();
            else Toast.makeText(this, success ? "Տեղադրված է վերջին տարբերակը։" :
                "Չհաջողվեց ստուգել թարմացումները։", Toast.LENGTH_SHORT).show();
        }
        requestedCheck = false;
    }
    private void showUpdateBanner() {
        boolean show = available != null && (screen.equals("list") || screen.equals("login"));
        updateBanner.setVisibility(show ? View.VISIBLE : View.GONE);
        if (show) updateBanner.setText("Հասանելի է V" + available.version + "   ·   Թարմացնել");
    }
    private void offerUpdate() {
        MailUpdate release = available;
        if (release == null || !active || screen.equals("compose")) return;
        new AlertDialog.Builder(this).setTitle("Bebest PM V" + release.version)
            .setMessage("Ներբեռնե՞լ նոր տարբերակը GitHub-ից։ Ներբեռնումից հետո բացեք APK-ն և հաստատեք թարմացումը՝ առանց հին ծրագիրը հեռացնելու։")
            .setNegativeButton("Ավելի ուշ", null)
            .setPositiveButton("Ներբեռնել", (dialog, which) -> {
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(release.url)).addCategory(Intent.CATEGORY_BROWSABLE)); }
                catch (ActivityNotFoundException e) { error("Հղումը բացելու համար անհրաժեշտ է դիտարկիչ։"); }
            }).show();
    }
    private void menu() {
        ArrayList<String> items = new ArrayList<>();
        items.add("Թարմացնել նամակները");
        items.add("Որոնել");
        items.add("＋ Ավելացնել փոստարկղ");
        items.add("Ծանուցումներ և համաժամացում");
        if (MailClient.isDirectId(account)) items.add("Հեռացնել այս փոստարկղը");
        items.add("Ստուգել ծրագրի թարմացումները");
        items.add("Դուրս գալ հաշվից");
        String[] arr = items.toArray(new String[0]);
        new AlertDialog.Builder(this).setTitle("Mail Bebest " + version).setItems(arr, (dlg, i) -> {
            String picked = arr[i];
            if (picked.startsWith("Թարմացնել")) load(account, folder, search, number, false);
            else if (picked.startsWith("Որոնել")) {
                EditText term = new EditText(this); term.setText(search); term.setHint("Թեմա կամ ուղարկող");
                term.setSingleLine();
                new AlertDialog.Builder(this).setTitle("Որոնել նամակներում").setView(term)
                    .setPositiveButton("Որոնել", (a,b) -> load(account, folder, term.getText().toString().trim(), 1, false))
                    .setNegativeButton("Չեղարկել", null).show();
            } else if (picked.startsWith("＋")) login(false, "", true);
            else if (picked.startsWith("Ծանուցումներ")) notificationsSetup(true);
            else if (picked.startsWith("Հեռացնել")) {
                new AlertDialog.Builder(this).setMessage("Հեռացնե՞լ " + email + " փոստարկղը։")
                    .setNegativeButton("Ոչ", null)
                    .setPositiveButton("Այո", (a,b) -> run(false, () -> { client.removeDirectAccount(account); return true; }, ok -> {
                        account = "";
                        if (!client.hasAnyAccount()) reset(); else enter();
                    })).show();
            } else if (picked.startsWith("Ստուգել")) checkUpdate(true);
            else if (picked.startsWith("Դուրս գալ")) run(false, () -> { client.logout(); return true; }, ok -> reset());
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
            title(page, "Փոստարկղ");
            gap(page, 12);
            text(page, "Այստեղ կհայտնվեն ադմինիստրատորի կամ ձեր ավելացրած փոստարկղերը։", 15, MUTED, false);
            gap(page, 18); button(page, "Թարմացնել", true, () -> load("", "INBOX", "", 1, false));
            gap(page, 10); button(page, "＋ Ավելացնել փոստարկղ", false, () -> login(false, "", true));
            return;
        }
        LinearLayout acctRow = group(page, true);
        Button boxBtn = button(acctRow, email + (boxes.length() > 1 ? "   ▾" : ""), false, this::selectBox);
        stretch(boxBtn);
        acctRow.addView(new Space(this), d(8), 1);
        button(acctRow, "＋", false, () -> login(false, "", true));
        gap(page, 14);
        String label = "Մուտքային", key = "from";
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
        button(heading, "＋ Գրել", true, () -> compose(null, false));
        gap(page, 8);
        if (!search.isEmpty()) button(page, search + "    ×", false, () -> load(account, folder, "", 1, false));
        if (messages.length() == 0) { gap(page, 24); text(page, "Նամակներ չկան", 16, MUTED, false); }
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
        button(bar, "‹  Փոստ", false, this::goBack);
        TextView when = text(bar, date(m,true), 13, MUTED, false); stretch(when); when.setGravity(Gravity.CENTER);
        boolean marked = m.optBoolean("flagged");
        Button star = button(bar, marked ? "★" : "☆", false, () ->
            run(false, () -> {
                client.setFlags(account, folder, m.getLong("uid"), null, !marked);
                m.put("flagged", !marked); row.put("flagged", !marked); return true;
            }, ok -> reader(m,row)));
        star.setContentDescription("Աստղանշել");
        gap(page, 20);
        text(page, m.optString("subject"), 22, INK, true);
        gap(page, 14); text(page, who(m,"from",false), 16, INK, true);
        text(page, who(m,"from",true), 14, MUTED, false).setTextIsSelectable(true);
        text(page, "Ում՝ " + who(m,"to",true), 14, MUTED, false);
        gap(page, 16);
        LinearLayout actions = group(page,true);
        stretch(button(actions, "Պատասխանել", true, () -> compose(m, true)));
        actions.addView(new Space(this), d(8), 1);
        stretch(button(actions, "Փոխանցել", false, () -> compose(m, false)));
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
        TextView label = title(bar, "  Նոր նամակ"); stretch(label);
        gap(page, 12); text(page, email, 14, BLUE, true); gap(page, 12);
        EditText to = field(page, "Ում", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        gap(page, 8);
        EditText cc = field(page, "Պատճեն", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        gap(page, 8); EditText subject = field(page, "Թեմա", InputType.TYPE_CLASS_TEXT);
        subject.setFilters(new InputFilter[]{new InputFilter.LengthFilter(300)});
        gap(page, 8); EditText body = field(page, "Նամակի տեքստը", InputType.TYPE_CLASS_TEXT);
        body.setSingleLine(false); body.setMinLines(8); body.setGravity(Gravity.TOP);
        body.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        body.setFilters(new InputFilter[]{new InputFilter.LengthFilter(100000)});
        if (original != null) {
            if (reply) {
                String target = who(original, "replyTo", true);
                to.setText(target.isEmpty() ? who(original,"from", true) : target);
            }
            subject.setText((reply ? "Re: " : "Fwd: ") + original.optString("subject"));
            body.setText("\n\n—— " + who(original,"from",false) + " ——\n> " + original.optString("text").replace("\n","\n> "));
            body.setSelection(0);
        }
        String initialTo = to.getText().toString(), initialSubject = subject.getText().toString(), initialBody = body.getText().toString();
        discardDraft = () -> {
            if (files.isEmpty() && initialTo.contentEquals(to.getText()) && initialSubject.contentEquals(subject.getText())
                && initialBody.contentEquals(body.getText()) && cc.length() == 0) { inbox(); return; }
            new AlertDialog.Builder(this).setMessage("Փակե՞լ առանց ուղարկելու։")
                .setNegativeButton("Շարունակել գրել", null).setPositiveButton("Փակել", (a,b) -> inbox()).show();
        };
        fileList = group(page, false);
        gap(page, 10);
        button(page, "＋ Կցել ֆայլ", false, () -> {
            if (files.size() >= 10) { error("Կարելի է կցել մինչև 10 ֆայլ։"); return; }
            pick(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), ADD_FILE);
        });
        button(bar, "Ուղարկել", true, () -> {
            String recipient = to.getText().toString().trim(), copy = cc.getText().toString().trim();
            String name = subject.getText().toString().trim(), content = body.getText().toString();
            if (recipient.isEmpty() || name.isEmpty() || content.trim().isEmpty()) {
                error("Լրացրեք հասցեն, թեման և նամակի տեքստը։"); return;
            }
            sending = true;
            run(false, () -> {
                JSONObject msg = new JSONObject().put("to", recipient).put("cc", copy).put("subject", name).put("text",content);
                if (reply) msg.put("inReplyTo", original.optString("messageId"));
                JSONArray attached = new JSONArray();
                int left = 8 * 1024 * 1024;
                for (Uri file : files) {
                    byte[] data = readLimited(getContentResolver().openInputStream(file), left);
                    if (data.length == 0) throw new Problem("Կցորդը դատարկ է։");
                    left -= data.length;
                    attached.put(new JSONObject().put("filename", filename(file))
                        .put("dataBase64", android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP)));
                }
                client.send(account, email, msg.put("attachments", attached));
                return true;
            }, ok -> {
                sending = false; inbox();
                Toast.makeText(this,"Նամակն ուղարկված է։", Toast.LENGTH_SHORT).show();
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
        catch (ActivityNotFoundException e) { error("Ֆայլերի ընտրությունը հասանելի չէ։"); }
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
            }, ok -> Toast.makeText(this, "Ֆայլը պահպանված է։", Toast.LENGTH_SHORT).show());
        }
    }
}
