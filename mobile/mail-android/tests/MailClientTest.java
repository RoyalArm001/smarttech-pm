package com.royalarm.mailbebest;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.*;
import java.util.regex.*;
import javax.net.ssl.SSLSocket;
import org.json.JSONObject;
import org.json.JSONArray;

// Pure JVM test. No Android device, HTTP service, account or mail server required.
public final class MailClientTest implements MailClient.Store, MailClient.Transport {
    String saved = "", directJson = "", pendingJson = "", syncMode = "push";
    int sends, logouts, browserExchanges;
    boolean revoked, rejectRead, rejectSend, setupDone;
    int rotations;
    String expectedChallenge = "";
    static void check(boolean ok) { if (!ok) throw new AssertionError(); }
    public String read() { return saved; }
    public void save(String token) { saved = token; }
    public void clear() { saved = ""; directJson = ""; pendingJson = ""; }
    public String readDirectAccounts() { return directJson; }
    public void saveDirectAccounts(String j) { directJson = j; }
    public String readPendingAuth() { return pendingJson; }
    public void savePendingAuth(String j) { pendingJson = j; }
    public void clearPendingAuth() { pendingJson = ""; }
    public String readSyncMode() { return syncMode; }
    public void saveSyncMode(String m) { syncMode = m; }
    public boolean isSetupCompleted() { return setupDone; }
    public void setSetupCompleted(boolean d) { setupDone = d; }
    public byte[] request(String path, JSONObject data, String token) throws Exception {
        JSONObject result = new JSONObject();
        switch (path) {
            case "auth/mail-app/exchange":
                check("android".equals(data.getString("platform")));
                check("mailbebest://callback".equals(data.getString("redirectUri")));
                check("droid-code".equals(data.getString("code")));
                String ver = data.getString("codeVerifier");
                String chall = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    MessageDigest.getInstance("SHA-256").digest(ver.getBytes(StandardCharsets.US_ASCII)));
                check(expectedChallenge.equals(chall));
                browserExchanges++;
                result.put("accessToken", "ok").put("refreshToken", "first");
                break;
            case "mobile/login":
                check(token.isEmpty() && data.getString("email").equals("demo@example.invalid"));
                result.put("mfaRequired", true).put("challengeId", "test");
                break;
            case "auth/mfa/verify":
                check(data.getString("challengeId").equals("test") && data.getString("code").equals("000000"));
                result.put("accessToken","ok").put("refreshToken","first");
                break;
            case "auth/refresh":
                String[] tokens = {"first", "second", "third", "fourth"};
                check(data.getString("refreshToken").equals(tokens[rotations]));
                result.put("accessToken","new").put("refreshToken",tokens[++rotations]);
                break;
            case "webmail/status":
                if (rejectRead) { rejectRead = false; throw new MailClient.AccessRejected(); }
                check(token.equals("ok") || token.equals("new"));
                JSONArray accounts = new JSONArray();
                accounts.put(new JSONObject().put("configured",false));
                accounts.put(new JSONObject().put("configured",true).put("email","inbox@example.invalid").put("accountId",""));
                if (!revoked) accounts.put(new JSONObject().put("configured",true).put("email","extra@example.invalid").put("accountId","extra"));
                result.put("enabled", true).put("accounts", accounts);
                break;
            case "webmail/messages?accountId=extra&mailbox=INBOX&q=hello+world":
                check(token.equals("new"));
                result.put("total", 3);
                break;
            case "webmail/send?accountId=extra":
                check(token.equals("new") && data.getString("to").equals("test@example.invalid"));
                if (rejectSend) { rejectSend = false; throw new MailClient.AccessRejected(); }
                sends++;
                break;
            case "logout":
                check(token.equals("new"));
                logouts++;
                break;
            default: throw new AssertionError(path);
        }
        return result.toString().getBytes(StandardCharsets.UTF_8);
    }
    void run() throws Exception {
        MailClient client = new MailClient(this, this);
        check(!client.restore());
        check(!client.login("demo@example.invalid","mock","",true));
        check(saved.isEmpty());
        check(client.login("","","000000",true));
        check(saved.equals("first") && client.accounts().length() == 2);
        client = new MailClient(this, this);
        check(client.restore());
        check(client.get("messages","extra","mailbox=INBOX&q=" + MailClient.enc("hello world")).getInt("total") == 3);
        check(saved.equals("second"));
        rejectRead = true;
        check(client.accounts().length() == 2 && saved.equals("third"));
        JSONObject mail = new JSONObject().put("to","test@example.invalid").put("subject","Sample").put("text","Local");
        client.send("extra","extra@example.invalid",mail);
        rejectSend = true;
        try { client.send("extra","extra@example.invalid",mail); throw new AssertionError("Send replay"); }
        catch (MailClient.AccessRejected expected) { check(saved.equals("fourth") && sends == 1); }
        revoked = true;
        try { client.send("extra","extra@example.invalid",mail); throw new AssertionError(); }
        catch (MailClient.Problem expected) { check(!expected.expired); }
        try { client.send("","other@example.invalid",mail); throw new AssertionError(); }
        catch (MailClient.Problem expected) { check(!expected.expired); }
        check(sends == 1);
        check(MailClient.readLimited(new ByteArrayInputStream(new byte[5]), 5).length == 5);
        try { MailClient.readLimited(new ByteArrayInputStream(new byte[6]), 5); throw new AssertionError(); }
        catch (MailClient.Problem expected) { check(!expected.expired); }
        client.logout();
        check(saved.isEmpty() && logouts == 1);
        check(!client.login("demo@example.invalid","mock","",false));
        check(client.login("","","000000",false) && saved.isEmpty());
        String app = "com.royalarm.mailbebest";
        JSONObject feed = new JSONObject().put("packageName", app).put("versionName", "2.1")
            .put("versionCode",21).put("url","https://example.invalid/ignored.apk");
        check(MailUpdate.parse(feed,app,21) == null && MailUpdate.parse(feed,app,22) == null);
        check(MailUpdate.parse(feed,app,1).url.equals(MailUpdate.BASE + "MailBebest-V2.1.apk"));
        try { MailUpdate.parse(feed, "other",1); throw new AssertionError(); } catch (java.io.IOException expected) {}
        for (String name : new String[]{"2.2","2.1.0","2.1/other.apk","2.10"}) {
            try { MailUpdate.parse(feed.put("versionName",name), app,1); throw new AssertionError(); }
            catch (java.io.IOException expected) {}
        }

        // Exercise Android browser PKCE handoff + Direct IMAP/SMTP + mixed multi-account
        MailClient dual = new MailClient(this, this);
        String authUrl = dual.startBrowserAuth(true);
        check(authUrl.contains("platform=android") && authUrl.contains("redirect_uri=mailbebest%3A%2F%2Fcallback"));
        Matcher mc = Pattern.compile("code_challenge=([^&]+)").matcher(authUrl);
        Matcher ms = Pattern.compile("state=([^&]+)").matcher(authUrl);
        check(mc.find() && ms.find());
        expectedChallenge = URLDecoder.decode(mc.group(1), StandardCharsets.UTF_8);
        String cbState = URLDecoder.decode(ms.group(1), StandardCharsets.UTF_8);
        check(dual.completeBrowserAuth("droid-code", cbState) && browserExchanges == 1 && dual.hasSession());

        DirectMail.ServerProfile guessed = DirectMail.guess("user@smarttechllc.am");
        check("mail.smarttechllc.am".equals(guessed.imapHost) && guessed.imapPort == 993 && guessed.smtpPort == 465);

        ServerSocket imapSrv = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        ServerSocket smtpSrv = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        int[] directStats = new int[2];
        ExecutorService pool = Executors.newCachedThreadPool();
        pool.submit(() -> {
            while (!imapSrv.isClosed()) {
                Socket s = imapSrv.accept();
                pool.submit(() -> { handleMockImap(s, directStats); return null; });
            }
            return null;
        });
        pool.submit(() -> {
            while (!smtpSrv.isClosed()) {
                Socket s = smtpSrv.accept();
                pool.submit(() -> { handleMockSmtp(s, directStats); return null; });
            }
            return null;
        });

        try {
            dual.directTlsHooks = (sock, h, p) -> { throw new AssertionError("Expected plain test socket"); };
            DirectMail.AccountConfig added = dual.addDirectAccount(new DirectMail.AccountConfig(
                "", "manual@example.am", "Manual User", "manual@example.am", "secret",
                "127.0.0.1", imapSrv.getLocalPort(), "plain",
                "127.0.0.1", smtpSrv.getLocalPort(), "plain"), true);
            check(MailClient.isDirectId(added.id) && dual.accounts().length() == 2); // 1 bebest (revoked cleared second) + 1 direct

            JSONObject folderList = dual.folders(added.id);
            check(folderList.getJSONArray("folders").length() >= 2);
            JSONObject msgList = dual.messages(added.id, "INBOX", "", 1, 25);
            check(msgList.getInt("total") == 1);
            JSONObject opened = dual.openMessage(added.id, "INBOX", 42L, true);
            check(opened.getString("text").contains("Direct Android Test"));
            byte[] att = dual.downloadAttachment(added.id, "INBOX", 42L, 0);
            check("apk-bytes".equals(new String(att, StandardCharsets.UTF_8)));

            JSONObject outMsg = new JSONObject()
                .put("to", "dest@example.am")
                .put("subject", "Test Direct Send")
                .put("text", "Body");
            dual.send(added.id, added.email, outMsg);
            check(directStats[0] == 1 && directStats[1] == 1);

            MailClient reloaded = new MailClient(this, this);
            check(reloaded.restore() && reloaded.getDirectAccounts().size() == 1);
            dual.removeDirectAccount(added.id);
            check(dual.getDirectAccounts().isEmpty());
        } finally {
            imapSrv.close();
            smtpSrv.close();
            pool.shutdownNow();
        }
        System.out.println("PASS: release validation, GET recovery, no POST replay, login, MFA, browser PKCE handoff, direct IMAP/SMTP + attachment, mixed accounts, sync prefs, logout");
    }

    static void handleMockImap(Socket s, int[] stats) throws Exception {
        try (s; InputStream in = s.getInputStream(); OutputStream out = s.getOutputStream()) {
            out.write("* OK Mock IMAP4rev1\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
            BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.US_ASCII));
            String sampleMime = "From: Sender <s@example.am>\r\nTo: <manual@example.am>\r\nSubject: Hi\r\nDate: Fri, 01 Jan 2027 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nDirect Android Test\r\n--b1\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=\"a.txt\"\r\nContent-Transfer-Encoding: base64\r\n\r\n" + Base64.getEncoder().encodeToString("apk-bytes".getBytes(StandardCharsets.UTF_8)) + "\r\n--b1--\r\n";
            String line;
            while ((line = r.readLine()) != null) {
                String[] sp = line.split(" ", 3);
                String tag = sp[0], cmd = sp.length > 1 ? sp[1].toUpperCase(Locale.ROOT) : "";
                if ("LOGIN".equals(cmd)) out.write((tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                else if ("LIST".equals(cmd)) out.write(("* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Sent) \"/\" \"Sent\"\r\n" + tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                else if ("STATUS".equals(cmd)) out.write(("* STATUS \"INBOX\" (UNSEEN 1)\r\n" + tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                else if ("SELECT".equals(cmd)) out.write(("* 1 EXISTS\r\n" + tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                else if ("UID".equals(cmd)) {
                    String sub = sp.length > 2 ? sp[2] : "";
                    if (sub.toUpperCase(Locale.ROOT).startsWith("SEARCH")) {
                        out.write(("* SEARCH 42\r\n" + tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                    } else if (sub.contains("BODY.PEEK[HEADER.FIELDS")) {
                        byte[] hdr = "From: Sender <s@example.am>\r\nSubject: Hi\r\nDate: Fri, 01 Jan 2027 10:00:00 +0000\r\n\r\n".getBytes(StandardCharsets.US_ASCII);
                        out.write(("* 1 FETCH (UID 42 FLAGS () BODY[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID CONTENT-TYPE)] {" + hdr.length + "}\r\n").getBytes(StandardCharsets.US_ASCII));
                        out.write(hdr);
                        out.write((")\r\n" + tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                    } else if (sub.contains("BODY.PEEK[]")) {
                        byte[] full = sampleMime.getBytes(StandardCharsets.US_ASCII);
                        out.write(("* 1 FETCH (UID 42 FLAGS () BODY[] {" + full.length + "}\r\n").getBytes(StandardCharsets.US_ASCII));
                        out.write(full);
                        out.write((")\r\n" + tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                    } else {
                        out.write((tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                    }
                } else if ("APPEND".equals(cmd)) {
                    out.write("+ Ready\r\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    Matcher lm = Pattern.compile("\\{(\\d+)\\}").matcher(line);
                    int n = lm.find() ? Integer.parseInt(lm.group(1)) : 0;
                    for (int i = 0; i < n; ++i) r.read();
                    r.readLine();
                    stats[1]++;
                    out.write((tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                } else if ("LOGOUT".equals(cmd)) { out.write((tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII)); break; }
                else out.write((tag + " OK\r\n").getBytes(StandardCharsets.US_ASCII));
                out.flush();
            }
        }
    }

    static void handleMockSmtp(Socket s, int[] stats) throws Exception {
        try (s; InputStream in = s.getInputStream(); OutputStream out = s.getOutputStream()) {
            out.write("220 mock-smtp\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
            BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.US_ASCII));
            String line;
            while ((line = r.readLine()) != null) {
                if (line.startsWith("EHLO")) out.write("250-ok\r\n250 AUTH PLAIN LOGIN\r\n".getBytes(StandardCharsets.US_ASCII));
                else if (line.startsWith("AUTH")) out.write("235 OK\r\n".getBytes(StandardCharsets.US_ASCII));
                else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) out.write("250 OK\r\n".getBytes(StandardCharsets.US_ASCII));
                else if ("DATA".equals(line)) {
                    out.write("354 Start\r\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    while ((line = r.readLine()) != null && !".".equals(line)) {}
                    stats[0]++;
                    out.write("250 Queued\r\n".getBytes(StandardCharsets.US_ASCII));
                } else if ("QUIT".equals(line)) { out.write("221 Bye\r\n".getBytes(StandardCharsets.US_ASCII)); break; }
                else out.write("250 OK\r\n".getBytes(StandardCharsets.US_ASCII));
                out.flush();
            }
        }
    }
    public static void main(String[] args) throws Exception { new MailClientTest().run(); }
}
