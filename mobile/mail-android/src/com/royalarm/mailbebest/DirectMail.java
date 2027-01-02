package com.royalarm.mailbebest;

import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.*;
import java.text.SimpleDateFormat;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.regex.*;
import javax.net.ssl.*;
import org.json.*;

// Zero-dependency direct IMAP4rev1 + SMTP + MIME + server auto-discovery engine.
// Pure JDK 11 / Android API 26+ (no android.* imports so JVM unit tests run without Android runtime).
final class DirectMail {

    interface TlsHooks {
        SSLSocket wrap(Socket tcp, String host, int port) throws Exception;
    }

    static final TlsHooks DEFAULT_TLS = (tcp, host, port) -> {
        SSLSocketFactory factory = (SSLSocketFactory)SSLSocketFactory.getDefault();
        SSLSocket ssl = (SSLSocket)factory.createSocket(tcp, host, port, true);
        SSLParameters params = ssl.getSSLParameters();
        params.setEndpointIdentificationAlgorithm("HTTPS");
        ssl.setSSLParameters(params);
        List<String> supported = Arrays.asList(ssl.getSupportedProtocols());
        ArrayList<String> want = new ArrayList<>();
        if (supported.contains("TLSv1.3")) want.add("TLSv1.3");
        if (supported.contains("TLSv1.2")) want.add("TLSv1.2");
        if (!want.isEmpty()) ssl.setEnabledProtocols(want.toArray(new String[0]));
        ssl.startHandshake();
        if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.getSession()))
            throw new SSLHandshakeException("TLS hostname mismatch for " + host);
        return ssl;
    };

    static final class AccountConfig {
        final String id, email, displayName, username, password, signature;
        final String imapHost, imapSecurity, smtpHost, smtpSecurity;
        final int imapPort, smtpPort;

        AccountConfig(String id, String email, String displayName, String username, String password,
                String imapHost, int imapPort, String imapSecurity,
                String smtpHost, int smtpPort, String smtpSecurity) {
            this(id, email, displayName, username, password, imapHost, imapPort, imapSecurity,
                smtpHost, smtpPort, smtpSecurity, "");
        }

        AccountConfig(String id, String email, String displayName, String username, String password,
                String imapHost, int imapPort, String imapSecurity,
                String smtpHost, int smtpPort, String smtpSecurity, String signature) {
            this.signature = signature;
            this.id = id;
            this.email = email;
            this.displayName = displayName;
            this.username = username;
            this.password = password;
            this.imapHost = imapHost;
            this.imapPort = imapPort;
            this.imapSecurity = imapSecurity;
            this.smtpHost = smtpHost;
            this.smtpPort = smtpPort;
            this.smtpSecurity = smtpSecurity;
        }

        JSONObject toJson() throws JSONException {
            return new JSONObject()
                .put("id", id)
                .put("email", email)
                .put("displayName", displayName)
                .put("signature", signature)
                .put("username", username)
                .put("password", password)
                .put("imapHost", imapHost)
                .put("imapPort", imapPort)
                .put("imapSecurity", imapSecurity)
                .put("smtpHost", smtpHost)
                .put("smtpPort", smtpPort)
                .put("smtpSecurity", smtpSecurity);
        }

        static AccountConfig fromJson(JSONObject o) {
            return new AccountConfig(
                o.optString("id"),
                o.optString("email"),
                o.optString("displayName"),
                o.optString("username"),
                o.optString("password"),
                o.optString("imapHost"),
                o.optInt("imapPort", 993),
                o.optString("imapSecurity", "tls"),
                o.optString("smtpHost"),
                o.optInt("smtpPort", 465),
                o.optString("smtpSecurity", "tls"), o.optString("signature", "")
            );
        }
    }

    static final class ServerProfile {
        final String provider, imapHost, imapSecurity, smtpHost, smtpSecurity;
        final int imapPort, smtpPort;

        ServerProfile(String provider, String imapHost, int imapPort, String imapSecurity,
                String smtpHost, int smtpPort, String smtpSecurity) {
            this.provider = provider;
            this.imapHost = imapHost;
            this.imapPort = imapPort;
            this.imapSecurity = imapSecurity;
            this.smtpHost = smtpHost;
            this.smtpPort = smtpPort;
            this.smtpSecurity = smtpSecurity;
        }
    }

    private static final Map<String, ServerProfile> KNOWN = new HashMap<>();
    static {
        ServerProfile smartTech = new ServerProfile("Smart Tech Corporate Mail", "mail.smarttechllc.am", 993, "tls", "mail.smarttechllc.am", 465, "tls");
        KNOWN.put("smarttechllc.am", smartTech);
        KNOWN.put("bebest.am", smartTech);
        ServerProfile gmail = new ServerProfile("Gmail", "imap.gmail.com", 993, "tls", "smtp.gmail.com", 465, "tls");
        KNOWN.put("gmail.com", gmail);
        KNOWN.put("googlemail.com", gmail);
        ServerProfile yandex = new ServerProfile("Yandex Mail", "imap.yandex.com", 993, "tls", "smtp.yandex.com", 465, "tls");
        KNOWN.put("yandex.ru", yandex);
        KNOWN.put("yandex.com", yandex);
        KNOWN.put("ya.ru", yandex);
        ServerProfile mailru = new ServerProfile("Mail.ru", "imap.mail.ru", 993, "tls", "smtp.mail.ru", 465, "tls");
        KNOWN.put("mail.ru", mailru);
        KNOWN.put("bk.ru", mailru);
        KNOWN.put("inbox.ru", mailru);
        KNOWN.put("list.ru", mailru);
        ServerProfile outlook = new ServerProfile("Microsoft Outlook", "outlook.office365.com", 993, "tls", "smtp-mail.outlook.com", 587, "starttls");
        KNOWN.put("outlook.com", outlook);
        KNOWN.put("hotmail.com", outlook);
        KNOWN.put("live.com", outlook);
        KNOWN.put("msn.com", outlook);
        ServerProfile icloud = new ServerProfile("iCloud Mail", "imap.mail.me.com", 993, "tls", "smtp.mail.me.com", 587, "starttls");
        KNOWN.put("icloud.com", icloud);
        KNOWN.put("me.com", icloud);
        KNOWN.put("zoho.com", new ServerProfile("Zoho Mail", "imap.zoho.com", 993, "tls", "smtp.zoho.com", 465, "tls"));
        KNOWN.put("zoho.eu", new ServerProfile("Zoho Mail", "imap.zoho.eu", 993, "tls", "smtp.zoho.eu", 465, "tls"));
        KNOWN.put("yahoo.com", new ServerProfile("Yahoo Mail", "imap.mail.yahoo.com", 993, "tls", "smtp.mail.yahoo.com", 465, "tls"));
        KNOWN.put("rambler.ru", new ServerProfile("Rambler", "imap.rambler.ru", 993, "tls", "smtp.rambler.ru", 465, "tls"));
    }

    static String domainOf(String email) {
        if (email == null) return "";
        int at = email.lastIndexOf('@');
        return at >= 0 && at + 1 < email.length() ? email.substring(at + 1).trim().toLowerCase(Locale.ROOT) : "";
    }

    static ServerProfile guess(String email) {
        String dom = domainOf(email);
        if (dom.isEmpty()) return new ServerProfile("Mail", "", 993, "tls", "", 465, "tls");
        ServerProfile hit = KNOWN.get(dom);
        if (hit != null) return hit;
        return new ServerProfile(dom, "mail." + dom, 993, "tls", "mail." + dom, 465, "tls");
    }

    static ServerProfile discover(String email, boolean allowProbe) {
        String dom = domainOf(email);
        if (dom.isEmpty()) return guess(email);
        ServerProfile hit = KNOWN.get(dom);
        if (hit != null || !allowProbe) return guess(email);
        String imapHost = "mail." + dom, imapSec = "tls"; int imapPort = 993;
        for (Object[] c : new Object[][]{{"imap." + dom, 993, "tls"}, {"mail." + dom, 993, "tls"}, {"imap." + dom, 143, "starttls"}, {"mail." + dom, 143, "starttls"}}) {
            if (probeTcp((String)c[0], (Integer)c[1])) { imapHost = (String)c[0]; imapPort = (Integer)c[1]; imapSec = (String)c[2]; break; }
        }
        String smtpHost = "mail." + dom, smtpSec = "tls"; int smtpPort = 465;
        for (Object[] c : new Object[][]{{"smtp." + dom, 465, "tls"}, {"mail." + dom, 465, "tls"}, {"smtp." + dom, 587, "starttls"}, {"mail." + dom, 587, "starttls"}}) {
            if (probeTcp((String)c[0], (Integer)c[1])) { smtpHost = (String)c[0]; smtpPort = (Integer)c[1]; smtpSec = (String)c[2]; break; }
        }
        return new ServerProfile(dom, imapHost, imapPort, imapSec, smtpHost, smtpPort, smtpSec);
    }

    private static boolean probeTcp(String host, int port) {
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(host, port), 1500);
            return true;
        } catch (Exception ignored) { return false; }
    }

    static boolean isSafeHost(String host) {
        if (host == null) return false;
        String h = host.trim();
        return h.length() >= 1 && h.length() <= 253 && !Pattern.compile("[\\s/\\\\:?#<>\"'@]").matcher(h).find();
    }

    static String cleanHeader(String s) {
        return s == null ? "" : s.replaceAll("[\\r\\n\\u0000]+", " ").trim();
    }

    static String decodeModifiedUtf7(String input) {
        if (input == null || input.indexOf('&') < 0) return input == null ? "" : input;
        StringBuilder sb = new StringBuilder(input.length());
        for (int i = 0; i < input.length(); ++i) {
            char ch = input.charAt(i);
            if (ch != '&') { sb.append(ch); continue; }
            int end = input.indexOf('-', i + 1);
            if (end < 0) { sb.append(ch); continue; }
            if (end == i + 1) { sb.append('&'); i = end; continue; }
            String b64 = input.substring(i + 1, end).replace(',', '/');
            while (b64.length() % 4 != 0) b64 += "=";
            try {
                byte[] bytes = Base64.getDecoder().decode(b64);
                sb.append(new String(bytes, StandardCharsets.UTF_16BE));
            } catch (Exception ignored) { sb.append(input, i, end + 1); }
            i = end;
        }
        return sb.toString();
    }

    static Charset charsetOrUtf8(String name) {
        if (name == null) return StandardCharsets.UTF_8;
        String clean = name.trim().replaceAll("^[\"']|[\"']$", "");
        if (clean.isEmpty() || clean.equalsIgnoreCase("utf8") || clean.equalsIgnoreCase("utf-8")) return StandardCharsets.UTF_8;
        try { return Charset.forName(clean); } catch (Exception ignored) { return StandardCharsets.UTF_8; }
    }

    static byte[] decodeQuotedPrintable(byte[] src) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(src.length);
        for (int i = 0; i < src.length; ++i) {
            byte b = src[i];
            if (b == '=' && i + 2 < src.length) {
                if (src[i + 1] == '\r' && src[i + 2] == '\n') { i += 2; continue; }
                if (src[i + 1] == '\n') { i += 1; continue; }
                int h1 = Character.digit(src[i + 1], 16), h2 = Character.digit(src[i + 2], 16);
                if (h1 >= 0 && h2 >= 0) { out.write((h1 << 4) | h2); i += 2; continue; }
            } else if (b == '=' && i + 1 < src.length && src[i + 1] == '\n') {
                i += 1; continue;
            }
            out.write(b);
        }
        return out.toByteArray();
    }

    static String encodeRfc2047(String val) {
        String s = cleanHeader(val);
        boolean ascii = true;
        for (int i = 0; i < s.length(); ++i) if (s.charAt(i) > 0x7E) { ascii = false; break; }
        if (ascii) return s;
        return "=?UTF-8?B?" + Base64.getEncoder().encodeToString(s.getBytes(StandardCharsets.UTF_8)) + "?=";
    }

    private static final Pattern RFC2047 = Pattern.compile("=\\?([^?]+)\\?([BQ])\\?([^?]*)\\?=", Pattern.CASE_INSENSITIVE);
    static String decodeRfc2047(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String collapsed = raw.replaceAll("\\?=\\s+=\\?", "?==?");
        Matcher m = RFC2047.matcher(collapsed);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            String cs = m.group(1), kind = m.group(2).toUpperCase(Locale.ROOT), pay = m.group(3);
            String repl = m.group(0);
            try {
                byte[] decoded = "B".equals(kind)
                    ? Base64.getDecoder().decode(pay)
                    : decodeQuotedPrintable(pay.replace('_', ' ').getBytes(StandardCharsets.US_ASCII));
                repl = new String(decoded, charsetOrUtf8(cs));
            } catch (Exception ignored) {}
            m.appendReplacement(sb, Matcher.quoteReplacement(repl));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String decodeUtf8OrLatin1(byte[] raw, int len) {
        try {
            CharsetDecoder dec = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT);
            return dec.decode(ByteBuffer.wrap(raw, 0, len)).toString();
        } catch (Exception ignored) {
            return new String(raw, 0, len, StandardCharsets.ISO_8859_1);
        }
    }

    static final class SplitResult {
        final Map<String, String> headers;
        final int bodyStart;
        SplitResult(Map<String, String> headers, int bodyStart) { this.headers = headers; this.bodyStart = bodyStart; }
    }

    static SplitResult splitHeaders(byte[] raw) {
        int bodyStart = raw.length;
        for (int i = 0; i < raw.length; ++i) {
            if (raw[i] == '\n') {
                if (i == 0 || (i == 1 && raw[0] == '\r')) { bodyStart = i + 1; break; }
                int prev = i - 1;
                if (raw[prev] == '\r') prev--;
                if (prev >= 0 && raw[prev] == '\n') { bodyStart = i + 1; break; }
            }
        }
        String head = decodeUtf8OrLatin1(raw, Math.min(bodyStart, raw.length)).replace("\r\n", "\n");
        Map<String, String> map = new HashMap<>();
        String curName = null;
        StringBuilder curVal = new StringBuilder();
        for (String line : head.split("\n")) {
            if (line.isEmpty()) continue;
            if ((line.charAt(0) == ' ' || line.charAt(0) == '\t') && curName != null) {
                curVal.append(' ').append(line.trim());
            } else {
                if (curName != null) map.merge(curName, curVal.toString(), (a, b) -> a + ", " + b);
                int colon = line.indexOf(':');
                if (colon > 0) {
                    curName = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                    curVal.setLength(0);
                    curVal.append(line.substring(colon + 1).trim());
                } else curName = null;
            }
        }
        if (curName != null) map.merge(curName, curVal.toString(), (a, b) -> a + ", " + b);
        return new SplitResult(map, bodyStart);
    }

    static String headerParam(String val, String key) {
        if (val == null || val.isEmpty()) return null;
        Matcher m = Pattern.compile("(?:^|;)\\s*" + Pattern.quote(key) + "\\s*=\\s*(?:\"([^\"]*)\"|([^;\\s]*))", Pattern.CASE_INSENSITIVE).matcher(val);
        if (!m.find()) return null;
        String raw = m.group(1) != null ? m.group(1) : m.group(2);
        return raw == null ? null : decodeRfc2047(raw.trim());
    }

    static JSONArray parseAddressList(String raw) throws JSONException {
        JSONArray arr = new JSONArray();
        if (raw == null || raw.trim().isEmpty()) return arr;
        StringBuilder cur = new StringBuilder();
        boolean inQ = false; int depth = 0;
        ArrayList<String> pieces = new ArrayList<>();
        for (int i = 0; i < raw.length(); ++i) {
            char c = raw.charAt(i);
            if (c == '"') inQ = !inQ;
            else if (!inQ && c == '<') depth++;
            else if (!inQ && c == '>' && depth > 0) depth--;
            if (c == ',' && !inQ && depth == 0) { pieces.add(cur.toString()); cur.setLength(0); }
            else cur.append(c);
        }
        pieces.add(cur.toString());
        Pattern angle = Pattern.compile("^(.*?)\\s*<([^<>\\s]+@[^<>\\s]+)>\\s*$");
        for (String piece : pieces) {
            String item = decodeRfc2047(piece).trim();
            if (item.isEmpty()) continue;
            Matcher m = angle.matcher(item);
            if (m.find()) {
                String name = m.group(1).trim().replaceAll("^\"|\"$", "");
                arr.put(new JSONObject().put("name", name).put("address", m.group(2).trim()));
            } else if (item.contains("@")) {
                arr.put(new JSONObject().put("name", "").put("address", item.replaceAll("[<>\"\\s]", "")));
            }
        }
        return arr;
    }

    private static String parseDateIso(String rawDate) {
        if (rawDate == null || rawDate.trim().isEmpty()) return Instant.now().toString();
        try {
            return ZonedDateTime.parse(cleanHeader(rawDate), DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toString();
        } catch (Exception ignored) {
            try { return OffsetDateTime.parse(cleanHeader(rawDate)).toInstant().toString(); }
            catch (Exception ignored2) { return Instant.now().toString(); }
        }
    }

    static final class AttachmentItem {
        final int index; final String filename, contentType; final boolean inline; final byte[] data;
        AttachmentItem(int index, String filename, String contentType, boolean inline, byte[] data) {
            this.index = index; this.filename = filename; this.contentType = contentType; this.inline = inline; this.data = data;
        }
    }

    static final class ParsedMail {
        final JSONObject json;
        final List<AttachmentItem> attachments;
        ParsedMail(JSONObject json, List<AttachmentItem> attachments) { this.json = json; this.attachments = attachments; }
    }

    static ParsedMail parseRawMime(byte[] raw, long uid, boolean seen, boolean flagged) throws JSONException {
        SplitResult top = splitHeaders(raw);
        ArrayList<String> textParts = new ArrayList<>();
        ArrayList<String> htmlParts = new ArrayList<>();
        ArrayList<AttachmentItem> attachments = new ArrayList<>();
        walkPart(raw, textParts, htmlParts, attachments);

        String bodyText = !textParts.isEmpty() ? String.join("\n\n", textParts).trim() : String.join("\n\n", htmlParts).trim();
        JSONArray attsJson = new JSONArray();
        for (AttachmentItem a : attachments) {
            attsJson.put(new JSONObject()
                .put("index", a.index)
                .put("filename", a.filename)
                .put("contentType", a.contentType)
                .put("inline", a.inline)
                .put("sizeBytes", a.data.length));
        }
        JSONObject out = new JSONObject()
            .put("uid", uid)
            .put("seen", seen)
            .put("flagged", flagged)
            .put("subject", decodeRfc2047(top.headers.getOrDefault("subject", "")))
            .put("from", parseAddressList(top.headers.get("from")))
            .put("to", parseAddressList(top.headers.get("to")))
            .put("cc", parseAddressList(top.headers.get("cc")))
            .put("replyTo", parseAddressList(top.headers.get("reply-to")))
            .put("messageId", cleanHeader(top.headers.getOrDefault("message-id", "")))
            .put("references", cleanHeader(top.headers.getOrDefault("references", "")))
            .put("dateIso", parseDateIso(top.headers.get("date")))
            .put("text", bodyText)
            .put("attachments", attsJson);
        return new ParsedMail(out, attachments);
    }

    private static void walkPart(byte[] part, List<String> textParts, List<String> htmlParts, List<AttachmentItem> attachments) {
        SplitResult sp = splitHeaders(part);
        String ct = sp.headers.getOrDefault("content-type", "text/plain; charset=utf-8");
        String mime = ct.split(";")[0].trim().toLowerCase(Locale.ROOT);
        String boundary = headerParam(ct, "boundary");
        int start = Math.min(sp.bodyStart, part.length);
        byte[] payload = Arrays.copyOfRange(part, start, part.length);

        if (mime.startsWith("multipart/") && boundary != null && !boundary.isEmpty()) {
            for (byte[] child : splitMultipart(payload, boundary)) walkPart(child, textParts, htmlParts, attachments);
            return;
        }
        String cte = sp.headers.getOrDefault("content-transfer-encoding", "").trim().toLowerCase(Locale.ROOT);
        byte[] decoded;
        if ("base64".equals(cte)) {
            try { decoded = Base64.getDecoder().decode(new String(payload, StandardCharsets.US_ASCII).replaceAll("\\s+", "")); }
            catch (Exception ignored) { decoded = payload; }
        } else if ("quoted-printable".equals(cte)) {
            decoded = decodeQuotedPrintable(payload);
        } else decoded = payload;

        String disp = sp.headers.getOrDefault("content-disposition", "");
        String dispType = disp.split(";")[0].trim().toLowerCase(Locale.ROOT);
        String filename = headerParam(disp, "filename");
        if (filename == null || filename.isEmpty()) filename = headerParam(ct, "name");
        if (filename == null) filename = "";
        boolean hasCid = sp.headers.containsKey("content-id");
        boolean isAtt = "attachment".equals(dispType) || !filename.isEmpty() || (!mime.startsWith("text/") && !mime.startsWith("multipart/"));
        if (isAtt && ("attachment".equals(dispType) || !filename.isEmpty() || (!"text/plain".equals(mime) && !"text/html".equals(mime)))) {
            boolean inline = "inline".equals(dispType) || (hasCid && !"attachment".equals(dispType));
            String finalName = filename.isEmpty() ? ("attachment-" + (attachments.size() + 1) + ".bin") : new File(filename).getName();
            attachments.add(new AttachmentItem(attachments.size(), finalName, mime, inline, decoded));
            return;
        }
        String text = new String(decoded, charsetOrUtf8(headerParam(ct, "charset")));
        if ("text/html".equals(mime)) htmlParts.add(htmlToPlain(text));
        else textParts.add(text);
    }

    private static List<byte[]> splitMultipart(byte[] data, String boundary) {
        ArrayList<byte[]> out = new ArrayList<>();
        String raw = new String(data, StandardCharsets.ISO_8859_1);
        String marker = "--" + boundary;
        int pos = raw.indexOf(marker);
        while (pos >= 0) {
            int after = pos + marker.length();
            if (after + 2 <= raw.length() && raw.charAt(after) == '-' && raw.charAt(after + 1) == '-') break;
            if (after < raw.length() && raw.charAt(after) == '\r') after++;
            if (after < raw.length() && raw.charAt(after) == '\n') after++;
            int next = raw.indexOf("\n" + marker, after);
            if (next < 0) next = raw.indexOf(marker, after);
            if (next < 0) break;
            int end = next > after && raw.charAt(next - 1) == '\r' ? next - 1 : next;
            if (end > after) out.add(Arrays.copyOfRange(data, after, end));
            pos = next + (raw.charAt(next) == '\n' ? 1 : 0);
        }
        return out;
    }

    private static String htmlToPlain(String html) {
        if (html == null || html.isEmpty()) return "";
        String s = html.replaceAll("(?is)<(script|style)[^>]*>.*?</\\1>", "");
        s = s.replaceAll("(?i)<\\s*br\\s*/?>", "\n").replaceAll("(?i)</(p|div|li|tr|h[1-6])>", "\n").replaceAll("<[^>]+>", "");
        s = s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"");
        return s.replaceAll("\\n{3,}", "\n\n").trim();
    }

    static final class ImapSession implements Closeable {
        private final AccountConfig cfg;
        private final TlsHooks tls;
        private Socket tcp;
        private InputStream in;
        private OutputStream out;
        private int seq;

        ImapSession(AccountConfig cfg, TlsHooks tls) { this.cfg = cfg; this.tls = tls == null ? DEFAULT_TLS : tls; }

        void connect() throws Exception {
            if (!isSafeHost(cfg.imapHost) || cfg.imapPort < 1 || cfg.imapPort > 65535)
                throw new MailClient.Problem(Ui.t("invalidImapServerAddressOrPort"));
            tcp = new Socket();
            tcp.connect(new InetSocketAddress(cfg.imapHost, cfg.imapPort), 20000);
            tcp.setSoTimeout(30000);
            if ("tls".equalsIgnoreCase(cfg.imapSecurity)) tcp = tls.wrap(tcp, cfg.imapHost, cfg.imapPort);
            in = new BufferedInputStream(tcp.getInputStream());
            out = tcp.getOutputStream();
            String greet = readLineAscii();
            if (!greet.startsWith("*")) throw new MailClient.Problem(Ui.t("noGreetingFromTheImapServer"));
            if ("starttls".equalsIgnoreCase(cfg.imapSecurity)) {
                ImapReply st = cmd("STARTTLS", null);
                if (!st.ok) throw new MailClient.Problem(Ui.t("theImapServerDoesNotSupport"));
                tcp = tls.wrap(tcp, cfg.imapHost, cfg.imapPort);
                in = new BufferedInputStream(tcp.getInputStream());
                out = tcp.getOutputStream();
            }
            String user = (cfg.username != null && !cfg.username.isEmpty()) ? cfg.username : cfg.email;
            ImapReply login = cmd("LOGIN " + quote(user) + " " + quote(cfg.password), null);
            if (!login.ok) throw new MailClient.Problem(Ui.t("incorrectEmailLoginOrPassword"));
        }

        private static String quote(String s) {
            return "\"" + (s == null ? "" : s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\r", "").replace("\n", "")) + "\"";
        }

        private static final class ImapLine {
            final String text; final List<byte[]> lits;
            ImapLine(String text, List<byte[]> lits) { this.text = text; this.lits = lits; }
        }
        private static final class ImapReply {
            final boolean ok; final List<ImapLine> untagged;
            ImapReply(boolean ok, List<ImapLine> untagged) { this.ok = ok; this.untagged = untagged; }
        }

        private String readLineAscii() throws IOException {
            ByteArrayOutputStream ba = new ByteArrayOutputStream(128);
            int b;
            while ((b = in.read()) != -1) {
                if (b == '\n') break;
                ba.write(b);
            }
            byte[] arr = ba.toByteArray();
            int len = arr.length;
            if (len > 0 && arr[len - 1] == '\r') len--;
            if (b == -1 && len == 0) throw new IOException("IMAP connection closed");
            return new String(arr, 0, len, StandardCharsets.US_ASCII);
        }

        private byte[] readExact(int count) throws IOException {
            byte[] buf = new byte[count];
            int off = 0;
            while (off < count) {
                int r = in.read(buf, off, count - off);
                if (r < 0) throw new IOException("IMAP stream truncated");
                off += r;
            }
            return buf;
        }

        private static final Pattern LIT = Pattern.compile("\\{(\\d+)\\}\\s*$");
        private ImapReply cmd(String command, byte[] payload) throws Exception {
            String tag = "A" + (++seq);
            if (payload != null) {
                out.write((tag + " " + command + " {" + payload.length + "}\r\n").getBytes(StandardCharsets.UTF_8));
                out.flush();
                String cont = readLineAscii();
                if (!cont.startsWith("+")) throw new MailClient.Problem(Ui.t("imapServerRefusedToSaveChanges"));
                out.write(payload);
                out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
            } else {
                out.write((tag + " " + command + "\r\n").getBytes(StandardCharsets.UTF_8));
            }
            out.flush();
            ArrayList<ImapLine> untagged = new ArrayList<>();
            while (true) {
                String line = readLineAscii();
                ArrayList<byte[]> lits = new ArrayList<>();
                while (true) {
                    Matcher m = LIT.matcher(line);
                    if (!m.find()) break;
                    int sz = Integer.parseInt(m.group(1));
                    if (sz < 0 || sz > 24 * 1024 * 1024) throw new MailClient.Problem(Ui.t("imapMessageIsTooLarge"));
                    lits.add(readExact(sz));
                    line = line + "\n" + readLineAscii();
                }
                if (line.regionMatches(true, 0, tag + " ", 0, tag.length() + 1)) {
                    String rest = line.substring(tag.length() + 1);
                    return new ImapReply(rest.regionMatches(true, 0, "OK", 0, 2), untagged);
                }
                if (line.startsWith("*")) untagged.add(new ImapLine(line, lits));
            }
        }

        JSONObject listFolders() throws Exception {
            ImapReply list = cmd("LIST \"\" \"*\"", null);
            if (!list.ok) throw new MailClient.Problem(Ui.t("couldNotGetFolders"));
            Pattern p = Pattern.compile("^\\*\\s+LIST\\s+\\(([^)]*)\\)\\s+(?:\"[^\"]*\"|NIL)\\s+(?:\"([^\"]+)\"|(\\S+))\\s*$", Pattern.CASE_INSENSITIVE);
            JSONArray outArr = new JSONArray();
            for (ImapLine l : list.untagged) {
                Matcher m = p.matcher(l.text);
                if (!m.find()) continue;
                String attrs = m.group(1).toLowerCase(Locale.ROOT);
                if (attrs.contains("\\noselect")) continue;
                String raw = m.group(2) != null ? m.group(2) : m.group(3);
                String disp = decodeModifiedUtf7(raw);
                String role = roleOf(attrs, disp);
                long unseen = 0;
                try {
                    ImapReply st = cmd("STATUS " + quote(raw) + " (UNSEEN)", null);
                    if (st.ok) {
                        for (ImapLine sl : st.untagged) {
                            Matcher um = Pattern.compile("UNSEEN\\s+(\\d+)", Pattern.CASE_INSENSITIVE).matcher(sl.text);
                            if (um.find()) unseen = Long.parseLong(um.group(1));
                        }
                    }
                } catch (Exception ignored) {}
                outArr.put(new JSONObject().put("path", raw).put("displayName", disp).put("role", role).put("unseen", unseen));
            }
            return new JSONObject().put("folders", outArr);
        }

        private static String roleOf(String attrs, String disp) {
            if ("INBOX".equalsIgnoreCase(disp)) return "inbox";
            if (attrs.contains("\\sent")) return "sent";
            if (attrs.contains("\\drafts")) return "drafts";
            if (attrs.contains("\\trash")) return "trash";
            if (attrs.contains("\\junk") || attrs.contains("\\spam")) return "junk";
            if (attrs.contains("\\archive") || attrs.contains("\\all")) return "archive";
            String low = disp.toLowerCase(Locale.ROOT);
            if (low.equals("sent") || low.equals("sent items") || low.equals("sent messages") || low.equals("отправленные")) return "sent";
            if (low.equals("drafts") || low.equals("draft") || low.equals("черновики")) return "drafts";
            if (low.equals("trash") || low.equals("deleted") || low.equals("корзина")) return "trash";
            if (low.equals("spam") || low.equals("junk") || low.equals("спам")) return "junk";
            if (low.equals("archive") || low.equals("архив")) return "archive";
            return "custom";
        }

        JSONObject listMessages(String mailbox, int page, int pageSize, String query) throws Exception {
            if (!cmd("SELECT " + quote(mailbox), null).ok) throw new MailClient.Problem(Ui.t("couldNotOpenFolder"));
            ImapReply search = cmd("UID SEARCH ALL", null);
            if (!search.ok) throw new MailClient.Problem(Ui.t("couldNotLoadMessages"));
            ArrayList<Long> uids = new ArrayList<>();
            for (ImapLine l : search.untagged) {
                if (!l.text.regionMatches(true, 0, "* SEARCH", 0, 8)) continue;
                for (String tok : l.text.substring(8).trim().split("\\s+")) {
                    if (!tok.isEmpty()) try { uids.add(Long.parseLong(tok)); } catch (NumberFormatException ignored) {}
                }
            }
            uids.sort(Collections.reverseOrder());
            String cleanQ = query == null ? "" : query.trim().toLowerCase(Locale.ROOT);
            int skip = cleanQ.isEmpty() ? Math.max(0, (page - 1) * pageSize) : 0;
            int take = cleanQ.isEmpty() ? pageSize : 200;
            List<Long> slice = uids.subList(Math.min(skip, uids.size()), Math.min(skip + take, uids.size()));

            ArrayList<JSONObject> rows = new ArrayList<>();
            if (!slice.isEmpty()) {
                StringBuilder set = new StringBuilder();
                for (int i = 0; i < slice.size(); ++i) { if (i > 0) set.append(','); set.append(slice.get(i)); }
                ImapReply fetch = cmd("UID FETCH " + set + " (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID CONTENT-TYPE)] BODYSTRUCTURE)", null);
                if (!fetch.ok) throw new MailClient.Problem(Ui.t("couldNotLoadHeaders"));
                Pattern pUid = Pattern.compile("\\bUID\\s+(\\d+)", Pattern.CASE_INSENSITIVE);
                Pattern pFlags = Pattern.compile("\\bFLAGS\\s+\\(([^)]*)\\)", Pattern.CASE_INSENSITIVE);
                for (ImapLine l : fetch.untagged) {
                    if (l.lits.isEmpty()) continue;
                    Matcher mu = pUid.matcher(l.text);
                    if (!mu.find()) continue;
                    long uid = Long.parseLong(mu.group(1));
                    Matcher mf = pFlags.matcher(l.text);
                    String flags = mf.find() ? mf.group(1).toLowerCase(Locale.ROOT) : "";
                    SplitResult sp = splitHeaders(l.lits.get(0));
                    String subj = decodeRfc2047(sp.headers.getOrDefault("subject", ""));
                    JSONArray from = parseAddressList(sp.headers.get("from"));
                    JSONArray to = parseAddressList(sp.headers.get("to"));
                    if (!cleanQ.isEmpty() && !subj.toLowerCase(Locale.ROOT).contains(cleanQ)
                        && !from.toString().toLowerCase(Locale.ROOT).contains(cleanQ)
                        && !to.toString().toLowerCase(Locale.ROOT).contains(cleanQ)) continue;
                    boolean hasAtt = l.text.toLowerCase(Locale.ROOT).contains("\"attachment\"")
                        || sp.headers.getOrDefault("content-type", "").toLowerCase(Locale.ROOT).contains("multipart/mixed");
                    rows.add(new JSONObject()
                        .put("uid", uid)
                        .put("seen", flags.contains("\\seen"))
                        .put("flagged", flags.contains("\\flagged"))
                        .put("hasAttachments", hasAtt)
                        .put("subject", subj)
                        .put("dateIso", parseDateIso(sp.headers.get("date")))
                        .put("from", from)
                        .put("to", to));
                }
            }
            rows.sort((a, b) -> Long.compare(b.optLong("uid"), a.optLong("uid")));
            int total = cleanQ.isEmpty() ? uids.size() : rows.size();
            JSONArray pageArr = new JSONArray();
            if (cleanQ.isEmpty()) {
                for (JSONObject r : rows) pageArr.put(r);
            } else {
                int s = Math.min((page - 1) * pageSize, rows.size()), e = Math.min(s + pageSize, rows.size());
                for (int i = s; i < e; ++i) pageArr.put(rows.get(i));
            }
            return new JSONObject().put("total", total).put("messages", pageArr);
        }

        ParsedMail fetchMessage(String mailbox, long uid, boolean markSeen) throws Exception {
            if (!cmd("SELECT " + quote(mailbox), null).ok) throw new MailClient.Problem(Ui.t("couldNotOpenFolder"));
            ImapReply fetch = cmd("UID FETCH " + uid + " (UID FLAGS BODY.PEEK[])", null);
            if (!fetch.ok) throw new MailClient.Problem(Ui.t("couldNotReadTheMessage"));
            ImapLine hit = null;
            for (ImapLine l : fetch.untagged) if (!l.lits.isEmpty()) { hit = l; break; }
            if (hit == null) throw new MailClient.Problem(Ui.t("messageNotFound"));
            Matcher mf = Pattern.compile("\\bFLAGS\\s+\\(([^)]*)\\)", Pattern.CASE_INSENSITIVE).matcher(hit.text);
            String flags = mf.find() ? mf.group(1).toLowerCase(Locale.ROOT) : "";
            boolean seen = flags.contains("\\seen"), flagged = flags.contains("\\flagged");
            if (markSeen && !seen) { cmd("UID STORE " + uid + " +FLAGS.SILENT (\\Seen)", null); seen = true; }
            return parseRawMime(hit.lits.get(0), uid, seen, flagged);
        }

        void setFlags(String mailbox, long uid, Boolean seen, Boolean flagged) throws Exception {
            if (!cmd("SELECT " + quote(mailbox), null).ok) throw new MailClient.Problem(Ui.t("couldNotOpenFolder"));
            if (seen != null) cmd("UID STORE " + uid + (seen ? " +FLAGS.SILENT" : " -FLAGS.SILENT") + " (\\Seen)", null);
            if (flagged != null) cmd("UID STORE " + uid + (flagged ? " +FLAGS.SILENT" : " -FLAGS.SILENT") + " (\\Flagged)", null);
        }

        void moveOrDelete(String mailbox, long uid, String target, boolean perm) throws Exception {
            if (!cmd("SELECT " + quote(mailbox), null).ok) throw new MailClient.Problem(Ui.t("couldNotOpenFolder"));
            if (perm) {
                cmd("UID STORE " + uid + " +FLAGS.SILENT (\\Deleted)", null);
                cmd("EXPUNGE", null);
                return;
            }
            if (!cmd("UID MOVE " + uid + " " + quote(target), null).ok) {
                if (!cmd("UID COPY " + uid + " " + quote(target), null).ok) throw new MailClient.Problem(Ui.t("moveFailed"));
                cmd("UID STORE " + uid + " +FLAGS.SILENT (\\Deleted)", null);
                cmd("EXPUNGE", null);
            }
        }

        void tryAppendSent(byte[] rawMime) {
            try {
                JSONArray fs = listFolders().optJSONArray("folders");
                if (fs == null) return;
                for (int i = 0; i < fs.length(); ++i) {
                    JSONObject f = fs.getJSONObject(i);
                    if ("sent".equals(f.optString("role"))) {
                        cmd("APPEND " + quote(f.optString("path")) + " (\\Seen)", rawMime);
                        break;
                    }
                }
            } catch (Exception ignored) {}
        }

        public void close() {
            try { if (out != null) cmd("LOGOUT", null); } catch (Exception ignored) {}
            try { if (tcp != null) tcp.close(); } catch (Exception ignored) {}
        }
    }

    static byte[] sendSmtp(AccountConfig cfg, JSONObject message, boolean verifyOnly, TlsHooks tls) throws Exception {
        if (!isSafeHost(cfg.smtpHost) || cfg.smtpPort < 1 || cfg.smtpPort > 65535)
            throw new MailClient.Problem(Ui.t("invalidSmtpServerAddressOrPort"));
        TlsHooks hook = tls == null ? DEFAULT_TLS : tls;
        try (Socket raw = new Socket()) {
            raw.connect(new InetSocketAddress(cfg.smtpHost, cfg.smtpPort), 20000);
            raw.setSoTimeout(30000);
            Socket sock = "tls".equalsIgnoreCase(cfg.smtpSecurity) ? hook.wrap(raw, cfg.smtpHost, cfg.smtpPort) : raw;
            try {
                BufferedReader[] br = {new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))};
                OutputStream[] os = {sock.getOutputStream()};
                int greet = smtpCode(br[0]);
                if (greet != 220) throw new MailClient.Problem(Ui.t("smtpServerDidNotRespond"));
                String ehlo = smtpCmd(br[0], os[0], "EHLO mail-bebest.local");
                if ("starttls".equalsIgnoreCase(cfg.smtpSecurity)) {
                    String st = smtpCmd(br[0], os[0], "STARTTLS");
                    if (!st.startsWith("220")) throw new MailClient.Problem(Ui.t("smtpStarttlsFailed"));
                    sock = hook.wrap(sock, cfg.smtpHost, cfg.smtpPort);
                    br[0] = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
                    os[0] = sock.getOutputStream();
                    ehlo = smtpCmd(br[0], os[0], "EHLO mail-bebest.local");
                }
                String user = (cfg.username != null && !cfg.username.isEmpty()) ? cfg.username : cfg.email;
                if (ehlo.toUpperCase(Locale.ROOT).contains("PLAIN")) {
                    String tok = Base64.getEncoder().encodeToString(("\0" + user + "\0" + cfg.password).getBytes(StandardCharsets.UTF_8));
                    String auth = smtpCmd(br[0], os[0], "AUTH PLAIN " + tok);
                    if (!auth.startsWith("235")) throw new MailClient.Problem(Ui.t("smtpSignInDenied"));
                } else {
                    if (!smtpCmd(br[0], os[0], "AUTH LOGIN").startsWith("334")) throw new MailClient.Problem(Ui.t("smtpAuthFailed"));
                    if (!smtpCmd(br[0], os[0], Base64.getEncoder().encodeToString(user.getBytes(StandardCharsets.UTF_8))).startsWith("334"))
                        throw new MailClient.Problem(Ui.t("smtpLoginError"));
                    if (!smtpCmd(br[0], os[0], Base64.getEncoder().encodeToString(cfg.password.getBytes(StandardCharsets.UTF_8))).startsWith("235"))
                        throw new MailClient.Problem(Ui.t("smtpPasswordError"));
                }
                if (verifyOnly) { smtpCmd(br[0], os[0], "QUIT"); return new byte[0]; }
                String to = message.optString("to"), cc = message.optString("cc");
                JSONArray rcpts = parseAddressList(to + (cc.isEmpty() ? "" : ", " + cc));
                if (rcpts.length() == 0) throw new MailClient.Problem(Ui.t("enterAValidRecipientEmailAddress"));
                if (!smtpCmd(br[0], os[0], "MAIL FROM:<" + cleanHeader(cfg.email) + ">").startsWith("250"))
                    throw new MailClient.Problem(Ui.t("smtpMailFromFailed"));
                for (int i = 0; i < rcpts.length(); ++i) {
                    String addr = rcpts.getJSONObject(i).optString("address");
                    if (!smtpCmd(br[0], os[0], "RCPT TO:<" + cleanHeader(addr) + ">").startsWith("250"))
                        throw new MailClient.Problem(Ui.t("recipientRejectedDetail") + addr);
                }
                if (!smtpCmd(br[0], os[0], "DATA").startsWith("354")) throw new MailClient.Problem(Ui.t("smtpDataFailed"));
                byte[] mime = buildMime(cfg, message);
                String stuffed = new String(mime, StandardCharsets.ISO_8859_1).replaceAll("(?m)^\\.", "..");
                os[0].write((stuffed + "\r\n.\r\n").getBytes(StandardCharsets.ISO_8859_1));
                os[0].flush();
                String sent = readSmtpReply(br[0]);
                if (!sent.startsWith("250")) throw new MailClient.Problem(Ui.t("sendError"));
                try { smtpCmd(br[0], os[0], "QUIT"); } catch (Exception ignored) {}
                return mime;
            } finally {
                if (sock != raw) try { sock.close(); } catch (Exception ignored) {}
            }
        }
    }

    private static String readSmtpReply(BufferedReader r) throws IOException {
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) {
            if (sb.length() > 0) sb.append('\n');
            sb.append(line);
            if (line.length() < 4 || line.charAt(3) == ' ') break;
        }
        if (line == null) throw new IOException("SMTP connection closed");
        return sb.toString();
    }

    private static int smtpCode(BufferedReader r) throws IOException {
        String s = readSmtpReply(r);
        return s.length() >= 3 ? Integer.parseInt(s.substring(0, 3)) : 0;
    }

    private static String smtpCmd(BufferedReader r, OutputStream os, String line) throws IOException {
        os.write((line + "\r\n").getBytes(StandardCharsets.UTF_8));
        os.flush();
        return readSmtpReply(r);
    }

    static byte[] buildMime(AccountConfig cfg, JSONObject msg) {
        StringBuilder sb = new StringBuilder();
        String from = (cfg.displayName == null || cfg.displayName.trim().isEmpty())
            ? "<" + cleanHeader(cfg.email) + ">"
            : encodeRfc2047(cfg.displayName) + " <" + cleanHeader(cfg.email) + ">";
        SimpleDateFormat rfc2822 = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss Z", Locale.US);
        rfc2822.setTimeZone(TimeZone.getTimeZone("UTC"));
        sb.append("From: ").append(from).append("\r\n");
        sb.append("To: ").append(cleanHeader(msg.optString("to"))).append("\r\n");
        String cc = msg.optString("cc");
        if (!cc.isEmpty()) sb.append("Cc: ").append(cleanHeader(cc)).append("\r\n");
        sb.append("Subject: ").append(encodeRfc2047(msg.optString("subject"))).append("\r\n");
        sb.append("Date: ").append(rfc2822.format(new Date())).append("\r\n");
        sb.append("Message-ID: <").append(UUID.randomUUID().toString().replace("-", "")).append("@").append(domainOf(cfg.email)).append(">\r\n");
        String reply = msg.optString("inReplyTo");
        if (!reply.isEmpty()) sb.append("In-Reply-To: ").append(cleanHeader(reply)).append("\r\n");
        sb.append("MIME-Version: 1.0\r\n");
        String b64Body = Base64.getMimeEncoder(76, new byte[]{'\r', '\n'}).encodeToString(
            msg.optString("text").replace("\r\n", "\n").replace("\n", "\r\n").getBytes(StandardCharsets.UTF_8));
        JSONArray atts = msg.optJSONArray("attachments");
        if (atts == null || atts.length() == 0) {
            sb.append("Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n").append(b64Body).append("\r\n");
        } else {
            String b = "----=_MailBebest_" + UUID.randomUUID().toString().replace("-", "");
            sb.append("Content-Type: multipart/mixed; boundary=\"").append(b).append("\"\r\n\r\n");
            sb.append("--").append(b).append("\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n").append(b64Body).append("\r\n");
            for (int i = 0; i < atts.length(); ++i) {
                JSONObject a = atts.optJSONObject(i);
                if (a == null) continue;
                String fn = encodeRfc2047(new File(cleanHeader(a.optString("filename", "attachment.bin"))).getName());
                sb.append("--").append(b).append("\r\nContent-Type: application/octet-stream; name=\"").append(fn).append("\"\r\n")
                    .append("Content-Disposition: attachment; filename=\"").append(fn).append("\"\r\n")
                    .append("Content-Transfer-Encoding: base64\r\n\r\n")
                    .append(a.optString("dataBase64")).append("\r\n");
            }
            sb.append("--").append(b).append("--\r\n");
        }
        return sb.toString().getBytes(StandardCharsets.US_ASCII);
    }
}
