package com.royalarm.mailbebest;

import android.app.job.*;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

public final class AlertJob extends JobService {
    // Share the live mail client and its serial queue. Concurrent token refreshes invalidate sessions.
    static final ExecutorService MAIL_WORKER = Executors.newSingleThreadExecutor();
    private static MailClient live;
    static void attach(MailClient client) { live = client; }
    static void detach(MailClient client) { if (live == client) live = null; }

    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile JobParameters running;

    @Override public boolean onStartJob(JobParameters params) {
        AppLanguage.init(this);
        if (!AppAlerts.enabled(this)) return false;
        running = params;
        MAIL_WORKER.execute(() -> {
            try {
                if (running != params || !AppAlerts.enabled(this)) return;
                checkPm(this, true, () -> running == params);
                SessionStore store = new SessionStore(this);
                if (running != params || "manual".equals(store.readSyncMode())) return;
                MailClient client = live;
                if (client == null) {
                    client = new MailClient(store, MailClient::https);
                    if (!client.restore()) return;
                }
                if (running == params) checkMail(client, params);
            } finally {
                main.post(() -> {
                    if (running == params) {
                        running = null;
                        jobFinished(params, false);
                    }
                });
            }
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        if (running == params) running = null;
        return false;
    }

    private void checkMail(MailClient client, JobParameters params) {
        JSONArray boxes;
        try {
            boxes = client.savedSession() ? client.accounts() : client.directBoxes();
        } catch (Exception unavailable) {
            boxes = client.directBoxes();
        }
        for (int i = 0; i < boxes.length(); i++) {
            if (running != params || !AppAlerts.enabled(this)) return;
            JSONObject box = boxes.optJSONObject(i);
            if (box == null) continue;
            String id = box.optString("accountId");
            if (MailClient.isDirectId(id) && !client.isSaved(id)) continue;
            try {
                JSONObject result = client.messages(id, "INBOX", "", 1, 10);
                if (running == params) AppAlerts.observe(this, false, id + ":" + box.optString("email"),
                    result.optJSONArray("messages"));
            } catch (Exception unavailable) { /* One unavailable mailbox must not block the others. */ }
        }
    }

    // Only the PM origin receives its own current session. An idle-limited login must not
    // be kept alive in the background. No message titles, cookies or bodies are persisted.
    private static final String ENDPOINT = "https://bebest.am/api/v1/notifications?limit=10";
    private static String session() {
        String all = CookieManager.getInstance().getCookie(ENDPOINT);
        if (all != null) for (String part : all.split(";")) {
            String cookie = part.trim();
            if (cookie.startsWith("sid=") && cookie.length() > 4) return cookie;
        }
        return "";
    }

    static void checkPm(Context c, boolean background, BooleanSupplier active) {
        try {
            if (!active.getAsBoolean() || !AppAlerts.enabled(c)) return;
            String cookie = session();
            if (cookie.isEmpty() || (background && !cookie.startsWith("sid=r1."))) return;
            HttpsURLConnection conn = (HttpsURLConnection)new URL(ENDPOINT).openConnection();
            try {
                conn.setConnectTimeout(5000);
                conn.setReadTimeout(8000);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Cookie", cookie);
                conn.setRequestProperty("X-Requested-With", "fetch");
                if (conn.getResponseCode() != 200) return;
                JSONObject result = MailClient.json(MailClient.readLimited(conn.getInputStream(), 256 * 1024));
                if (active.getAsBoolean() && cookie.equals(session()))
                    AppAlerts.observe(c, true, cookie, result.optJSONArray("notifications"));
            } finally { conn.disconnect(); }
        } catch (Exception offline) { /* Keep the previous successful baseline. */ }
    }
}
