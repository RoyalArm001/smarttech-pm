package com.royalarm.mailbebest;

import java.io.*;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.*;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

// All requests, session rotation and disk access run on the same worker.
final class MailClient {
    static final String ANDROID_CALLBACK_URI = "mailbebest://callback";

    interface Store {
        String read();
        void save(String refresh) throws Exception;
        void clear();
        void clearSession();
        default String readDirectAccounts() { return ""; }
        default void saveDirectAccounts(String json) throws Exception {}
        default String readPendingAuth() { return ""; }
        default void savePendingAuth(String json) {}
        default void clearPendingAuth() {}
        default String readSyncMode() { return "push"; }
        default void saveSyncMode(String mode) {}
        default boolean isSetupCompleted() { return false; }
        default void setSetupCompleted(boolean done) {}
    }

    interface Transport {
        byte[] request(String path, JSONObject data, String access) throws Exception;
    }

    static class Problem extends Exception {
        final boolean expired;
        Problem(String text) { this(text, false); }
        Problem(String text, boolean expired) { super(text); this.expired = expired; }
    }

    static final class AccessRejected extends Problem {
        AccessRejected() { super(Ui.t("sessionRefreshedTryAgain")); }
    }

    static byte[] readLimited(InputStream input, int limit) throws Exception {
        if (input == null) throw new IOException();
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int count;
            while ((count = in.read(buf)) != -1) {
                if (out.size() + count > limit) throw new Problem(Ui.t("fileIsTooLarge"));
                out.write(buf, 0, count);
            }
            return out.toByteArray();
        }
    }

    static byte[] https(String path, JSONObject data, String access) throws Exception {
        HttpsURLConnection conn = (HttpsURLConnection)new URL("https://bebest.am/api/v1/" + path).openConnection();
        try {
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(45000);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("X-Requested-With", "fetch");
            conn.setRequestProperty("User-Agent", "MailBebest (Android)");
            if (!access.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + access);
            if (data != null) {
                byte[] json = data.toString().getBytes(StandardCharsets.UTF_8);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(json.length);
                conn.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = conn.getOutputStream()) { out.write(json); }
            }
            int status = conn.getResponseCode();
            if (status >= 200 && status < 300) return readLimited(conn.getInputStream(), 24 * 1024 * 1024);
            String code = "";
            try { code = json(readLimited(conn.getErrorStream(), 65536)).optString("code"); }
            catch (Exception ignored) {}
            if ("MAIL_AUTH_FAILED".equals(code))
                throw new Problem(Ui.t("contactYourAdministratorToReconnectThe"));
            if (status == 401 && !access.isEmpty()) throw new AccessRejected();
            if ("MFA_SETUP_REQUIRED".equals(code) || "MUST_CHANGE_PASSWORD".equals(code))
                throw new Problem(Ui.t("finishSettingUpYourAccountIn"), true);
            if (status == 401 && path.equals("auth/refresh"))
                throw new Problem(Ui.t("signInAgain"), true);
            if (status == 403 && path.equals("webmail/status"))
                throw new Problem(Ui.t("mailAccessIsRestricted"), true);
            if (status == 429) throw new Problem(Ui.t("tooManyRequestsTryAgainLater"));
            if (path.equals("mobile/login") || path.startsWith("auth/mfa/"))
                throw new Problem(Ui.t("checkYourCredentialsOrVerificationCode"));
            if (path.equals("auth/mail-app/exchange"))
                throw new Problem(Ui.t("couldNotConfirmSignInOn"));
            throw new Problem(Ui.t("serverError") + status + ")");
        } finally { conn.disconnect(); }
    }

    static JSONObject json(byte[] bytes) throws Exception {
        return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
    }
    static String enc(String text) throws Exception { return URLEncoder.encode(text, "UTF-8"); }
    static JSONArray array(JSONObject data, String key) {
        JSONArray items = data.optJSONArray(key);
        return items == null ? new JSONArray() : items;
    }

    private final Store store;
    private final Transport transport;
    private final ArrayList<DirectMail.AccountConfig> directAccounts = new ArrayList<>();
    DirectMail.TlsHooks directTlsHooks = DirectMail.DEFAULT_TLS;
    String webOrigin = "https://bebest.am";
    private String access = "", refresh = "", challenge = "";
    private long renewAt;
    private boolean remember;
    private final Set<String> rememberedDirect = new HashSet<>();

    MailClient(Store store, Transport transport) { this.store = store; this.transport = transport; }

    boolean restore() {
        refresh = store.read();
        loadDirectAccounts();
        remember = !refresh.isEmpty();
        return hasAnyAccount();
    }

    boolean savedSession() { return remember && !refresh.isEmpty(); }
    boolean hasSession() { return !refresh.isEmpty() || !access.isEmpty(); }
    boolean hasDirectAccounts() { return !directAccounts.isEmpty(); }
    boolean hasAnyAccount() { return hasSession() || hasDirectAccounts(); }
    List<DirectMail.AccountConfig> getDirectAccounts() { return new ArrayList<>(directAccounts); }
    static boolean isDirectId(String id) { return id != null && id.startsWith("direct:"); }

    private void loadDirectAccounts() {
        directAccounts.clear();
        rememberedDirect.clear();
        String raw = store.readDirectAccounts();
        if (raw == null || raw.isEmpty()) return;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); ++i) {
                DirectMail.AccountConfig c = DirectMail.AccountConfig.fromJson(arr.getJSONObject(i));
                if (!c.email.isEmpty() && !c.imapHost.isEmpty()) {
                    directAccounts.add(c);
                    rememberedDirect.add(c.id);
                }
            }
        } catch (Exception ignored) {}
    }

    private void storeAccounts(List<DirectMail.AccountConfig> accounts, Set<String> saved) throws Exception {
        JSONArray arr = new JSONArray();
        for (DirectMail.AccountConfig c : accounts) if (saved.contains(c.id)) arr.put(c.toJson());
        store.saveDirectAccounts(arr.toString());
    }

    String startBrowserAuth(boolean save) throws Exception {
        SecureRandom rng = new SecureRandom();
        byte[] vBytes = new byte[48], sBytes = new byte[24];
        rng.nextBytes(vBytes); rng.nextBytes(sBytes);
        String verifier = Base64.getUrlEncoder().withoutPadding().encodeToString(vBytes);
        String state = Base64.getUrlEncoder().withoutPadding().encodeToString(sBytes);
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII));
        String challengeS256 = Base64.getUrlEncoder().withoutPadding().encodeToString(digest);
        store.savePendingAuth(new JSONObject()
            .put("state", state)
            .put("verifier", verifier)
            .put("save", save)
            .toString());
        return webOrigin.replaceAll("/+$", "") + "/#mail-app-auth?"
            + "platform=android"
            + "&redirect_uri=" + enc(ANDROID_CALLBACK_URI)
            + "&code_challenge=" + enc(challengeS256)
            + "&code_challenge_method=S256"
            + "&state=" + enc(state);
    }

    boolean completeBrowserAuth(String code, String state) throws Exception {
        String raw = store.readPendingAuth();
        store.clearPendingAuth();
        if (raw == null || raw.isEmpty())
            throw new Problem(Ui.t("signInRequestNotFoundOr"));
        JSONObject p = new JSONObject(raw);
        String expectedState = p.optString("state");
        String verifier = p.optString("verifier");
        boolean save = p.optBoolean("save", true);
        if (code == null || code.isEmpty() || expectedState.isEmpty() ||
            !MessageDigest.isEqual(expectedState.getBytes(StandardCharsets.UTF_8), (state == null ? "" : state).getBytes(StandardCharsets.UTF_8))) {
            throw new Problem(Ui.t("invalidConfirmationFromBebestAm"));
        }
        JSONObject exchanged = json(transport.request("auth/mail-app/exchange", new JSONObject()
            .put("platform", "android")
            .put("code", code)
            .put("redirectUri", ANDROID_CALLBACK_URI)
            .put("codeVerifier", verifier), ""));
        JSONObject user = exchanged.optJSONObject("user");
        if (exchanged.optBoolean("mfaSetupRequired") || (user != null && user.optBoolean("mustChangePassword")))
            throw new Problem(Ui.t("finishSettingUpYourAccountIn"), true);
        remember = save;
        session(exchanged);
        return true;
    }

    boolean login(String email, String password, String code, boolean save) throws Exception {
        JSONObject response;
        if (code.isEmpty()) {
            challenge = "";
            response = json(transport.request("mobile/login",
                new JSONObject().put("email", email).put("password", password), ""));
        } else {
            response = json(transport.request("auth/mfa/verify",
                new JSONObject().put("challengeId", challenge).put("code", code), ""));
        }
        if (response.optBoolean("mfaRequired")) { challenge = response.getString("challengeId"); return false; }
        challenge = "";
        JSONObject user = response.optJSONObject("user");
        if (response.optBoolean("mfaSetupRequired") || (user != null && user.optBoolean("mustChangePassword")))
            throw new Problem(Ui.t("finishSettingUpYourAccountIn"), true);
        remember = save;
        session(response);
        return true;
    }

    private void session(JSONObject result) throws Exception {
        access = result.getString("accessToken");
        refresh = result.optString("refreshToken");
        renewAt = System.currentTimeMillis() + Math.max(5, result.optInt("expiresIn", 600) - 60) * 1000L;
        if (remember && !refresh.isEmpty()) {
            try { store.save(refresh); }
            catch (Exception ex) { clearSessionOnly(); throw new Problem(Ui.t("couldNotSaveSignInTry"), true); }
        } else if (!remember) {
            store.clearSession();
        }
    }

    private String token() throws Exception {
        if (access.isEmpty() || System.currentTimeMillis() >= renewAt) {
            if (refresh.isEmpty()) throw new Problem(Ui.t("signInAgain"), true);
            session(json(transport.request("auth/refresh", new JSONObject().put("refreshToken", refresh), "")));
        }
        return access;
    }

    void clearSessionOnly() {
        access = refresh = challenge = "";
        remember = false;
        store.clearSession();
    }

    void clear() {
        access = refresh = challenge = "";
        directAccounts.clear();
        rememberedDirect.clear();
        remember = false;
        store.clear();
    }

    void logout() {
        String old = access;
        clear();
        if (!old.isEmpty()) {
            try { transport.request("logout", new JSONObject(), old); } catch (Exception ignored) {}
        }
    }

    DirectMail.AccountConfig verifyDirectAccount(DirectMail.AccountConfig input) throws Exception {
        String cleanEmail = input.email == null ? "" : input.email.trim().toLowerCase(Locale.ROOT);
        if (!cleanEmail.contains("@")) throw new Problem(Ui.t("enterAValidEmailAddress"));
        if (input.password == null || input.password.isEmpty()) throw new Problem(Ui.t("enterYourMailboxPassword"));
        String id = (input.id != null && !input.id.isEmpty()) ? input.id : ("direct:" + UUID.randomUUID().toString().replace("-", "").substring(0, 12));
        DirectMail.AccountConfig cfg = new DirectMail.AccountConfig(
            id, cleanEmail, input.displayName == null ? "" : input.displayName.trim(),
            (input.username == null || input.username.trim().isEmpty()) ? cleanEmail : input.username.trim(),
            input.password, input.imapHost.trim(), input.imapPort, input.imapSecurity,
            input.smtpHost.trim(), input.smtpPort, input.smtpSecurity);

        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(cfg, directTlsHooks)) {
            imap.connect();
            imap.listFolders();
        }
        DirectMail.sendSmtp(cfg, new JSONObject(), true, directTlsHooks);

        for (DirectMail.AccountConfig old : directAccounts) {
            if (old.email.equalsIgnoreCase(cleanEmail)) {
                return new DirectMail.AccountConfig(old.id, cfg.email, old.displayName, cfg.username, cfg.password,
                    cfg.imapHost, cfg.imapPort, cfg.imapSecurity, cfg.smtpHost, cfg.smtpPort, cfg.smtpSecurity, old.signature);
            }
        }
        return cfg;
    }

    DirectMail.AccountConfig saveSender(DirectMail.AccountConfig cfg, String name, String signature, boolean save) throws Exception {
        String display = name.trim();
        if (display.isEmpty() || display.length() > 100 || display.chars().anyMatch(Character::isISOControl))
            throw new Problem(Ui.t("enterASenderName"));
        if (signature.length() > 2000) throw new Problem(Ui.t("signatureTooLong"));
        DirectMail.AccountConfig next = new DirectMail.AccountConfig(cfg.id, cfg.email, display, cfg.username,
            cfg.password, cfg.imapHost, cfg.imapPort, cfg.imapSecurity, cfg.smtpHost, cfg.smtpPort, cfg.smtpSecurity, signature.trim());
        List<DirectMail.AccountConfig> updated = new ArrayList<>(directAccounts);
        int idx = -1;
        for (int i = 0; i < updated.size(); i++) if (updated.get(i).id.equals(cfg.id)) idx = i;
        if (idx < 0) updated.add(next); else updated.set(idx, next);
        Set<String> saved = new HashSet<>(rememberedDirect);
        if (save) saved.add(cfg.id); else saved.remove(cfg.id);
        if (save || rememberedDirect.contains(cfg.id)) storeAccounts(updated, saved);
        directAccounts.clear(); directAccounts.addAll(updated);
        rememberedDirect.clear(); rememberedDirect.addAll(saved);
        return next;
    }

    boolean isSaved(String id) { return rememberedDirect.contains(id); }
    DirectMail.AccountConfig sender(String id) {
        for (DirectMail.AccountConfig c : directAccounts) if (c.id.equals(id)) return c;
        return null;
    }

    String signatureFor(String id) {
        DirectMail.AccountConfig c = sender(id);
        return c == null || c.signature.isEmpty() ? "" : "\n\n" + c.signature;
    }

    void removeDirectAccount(String id) throws Exception {
        List<DirectMail.AccountConfig> updated = new ArrayList<>(directAccounts);
        updated.removeIf(c -> c.id.equals(id));
        if (rememberedDirect.contains(id)) storeAccounts(updated, rememberedDirect);
        rememberedDirect.remove(id);
        directAccounts.clear(); directAccounts.addAll(updated);
    }

    private DirectMail.AccountConfig findDirect(String id) throws Problem {
        for (DirectMail.AccountConfig c : directAccounts) {
            if (c.id.equals(id)) return c;
        }
        throw new Problem(Ui.t("mailboxNotFoundOrRemoved"));
    }

    byte[] request(String path, String account, String query, JSONObject body) throws Exception {
        String suffix = account.isEmpty() ? "" : "accountId=" + enc(account);
        if (!query.isEmpty()) suffix += (suffix.isEmpty() ? "" : "&") + query;
        String route = "webmail/" + path + (suffix.isEmpty() ? "" : "?" + suffix);
        try { return transport.request(route, body, token()); }
        catch (AccessRejected expiredAccess) {
            access = "";
            String renewed = token();
            if (body != null) throw expiredAccess; // Never replay outgoing mail.
            return transport.request(route, null, renewed);
        }
    }

    JSONObject get(String path, String account, String query) throws Exception {
        return json(request(path, account, query, null));
    }

    JSONArray accounts() throws Exception {
        JSONArray boxes = new JSONArray();
        if (hasSession()) {
            JSONObject status = get("status", "", "");
            if (status.optBoolean("enabled")) {
                JSONArray all = array(status, "accounts");
                for (int i = 0; i < all.length(); ++i) {
                    JSONObject box = all.getJSONObject(i);
                    if (box.optBoolean("configured")) boxes.put(box);
                }
            }
        }
        appendDirectBoxes(boxes);
        return boxes;
    }

    JSONArray directBoxes() {
        JSONArray boxes = new JSONArray();
        appendDirectBoxes(boxes);
        return boxes;
    }

    private void appendDirectBoxes(JSONArray boxes) {
        for (DirectMail.AccountConfig c : directAccounts) {
            try {
                boxes.put(new JSONObject().put("accountId", c.id).put("email", c.email)
                    .put("configured", true).put("direct", true));
            } catch (org.json.JSONException invalid) { throw new IllegalStateException(invalid); }
        }
    }

    JSONObject folders(String account) throws Exception {
        if (!isDirectId(account)) return get("folders", account, "refresh=1");
        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(findDirect(account), directTlsHooks)) {
            imap.connect();
            return imap.listFolders();
        }
    }

    JSONObject messages(String account, String mailbox, String query, int page, int pageSize) throws Exception {
        if (!isDirectId(account)) {
            return get("messages", account, "mailbox=" + enc(mailbox) + "&page=" + page + "&pageSize=" + pageSize + "&q=" + enc(query) + "&refresh=1");
        }
        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(findDirect(account), directTlsHooks)) {
            imap.connect();
            return imap.listMessages(mailbox, page, pageSize, query);
        }
    }

    JSONObject openMessage(String account, String mailbox, long uid, boolean markSeen) throws Exception {
        if (!isDirectId(account)) {
            return get("messages/" + uid, account, "mailbox=" + enc(mailbox) + "&markSeen=" + (markSeen ? "1" : "0"));
        }
        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(findDirect(account), directTlsHooks)) {
            imap.connect();
            return imap.fetchMessage(mailbox, uid, markSeen).json;
        }
    }

    byte[] downloadAttachment(String account, String mailbox, long uid, int index) throws Exception {
        if (!isDirectId(account)) {
            return request("messages/" + uid + "/attachments/" + index + "/download", account, "mailbox=" + enc(mailbox), null);
        }
        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(findDirect(account), directTlsHooks)) {
            imap.connect();
            DirectMail.ParsedMail pm = imap.fetchMessage(mailbox, uid, false);
            for (DirectMail.AttachmentItem a : pm.attachments) {
                if (a.index == index) return a.data;
            }
            throw new Problem(Ui.t("attachmentNotFound"));
        }
    }

    void setFlags(String account, String mailbox, long uid, Boolean seen, Boolean flagged) throws Exception {
        if (!isDirectId(account)) {
            JSONObject body = new JSONObject().put("mailbox", mailbox);
            if (seen != null) body.put("seen", seen.booleanValue());
            if (flagged != null) body.put("flagged", flagged.booleanValue());
            request("messages/" + uid + "/flags", account, "", body);
            return;
        }
        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(findDirect(account), directTlsHooks)) {
            imap.connect();
            imap.setFlags(mailbox, uid, seen, flagged);
        }
    }

    void moveOrDelete(String account, String mailbox, long uid, String targetMailbox, boolean deletePerm) throws Exception {
        if (!isDirectId(account)) {
            JSONObject body = new JSONObject().put("mailbox", mailbox);
            if (deletePerm) body.put("deletePermanent", true);
            else body.put("targetMailbox", targetMailbox);
            request("messages/" + uid + "/move", account, "", body);
            return;
        }
        try (DirectMail.ImapSession imap = new DirectMail.ImapSession(findDirect(account), directTlsHooks)) {
            imap.connect();
            imap.moveOrDelete(mailbox, uid, targetMailbox, deletePerm);
        }
    }

    void send(String account, String email, JSONObject message) throws Exception {
        if (isDirectId(account)) {
            DirectMail.AccountConfig cfg = findDirect(account);
            byte[] rawMime = DirectMail.sendSmtp(cfg, message, false, directTlsHooks);
            try (DirectMail.ImapSession imap = new DirectMail.ImapSession(cfg, directTlsHooks)) {
                imap.connect();
                imap.tryAppendSent(rawMime);
            } catch (Exception ignored) {}
            return;
        }
        JSONArray boxes = accounts();
        for (int i = 0; i < boxes.length(); ++i) {
            JSONObject box = boxes.getJSONObject(i);
            if (email.equals(box.optString("email")) && account.equals(box.optString("accountId"))) {
                request("send", account, "", message);
                return;
            }
        }
        throw new Problem(Ui.t("mailboxChangedRefreshTheList"));
    }
}
