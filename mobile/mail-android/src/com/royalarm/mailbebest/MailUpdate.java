package com.royalarm.mailbebest;

import java.io.*;
import java.security.MessageDigest;
import java.util.Locale;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

// Stable release asset, independent of the PM latest-release pointer and its version.
final class MailUpdate {
    static final String BASE = "https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-android/";
    final String version, url, sha256;
    final int code;
    static final int MAX_APK = 64 * 1024 * 1024;

    private MailUpdate(String version, int code, String digest) {
        this.code = code;
        this.sha256 = digest.toLowerCase(Locale.ROOT);
        this.version = version;
        this.url = BASE + "MailBebest-V" + version + ".apk";
    }

    static MailUpdate parse(JSONObject info, String packageName, int currentCode) throws Exception {
        String name = info.getString("versionName");
        String digest = info.optString("sha256", "");
        Object rawCode = info.get("versionCode");
        if (!(rawCode instanceof Integer || rawCode instanceof Long)) throw new IOException("Invalid version code");
        int code = info.getInt("versionCode");
        if (info.getLong("versionCode") != code) throw new IOException("Version code overflow");
        if (!digest.matches("[a-fA-F0-9]{64}") || !packageName.equals(info.getString("packageName")) || !name.matches("[1-9][0-9]{0,6}\\.[0-9]")
                || code != Integer.parseInt(name.replace(".", "")))
            throw new IOException("Invalid Android release");
        return code > currentCode ? new MailUpdate(name, code, digest) : null;
    }

    static boolean isReleaseUrl(URL url) {
        return "https".equals(url.getProtocol()) && url.getUserInfo() == null && url.getPort() == -1 &&
            url.getRef() == null && ((BASE + "mail-android.json").equals(url.toExternalForm()) ||
            "release-assets.githubusercontent.com".equals(url.getHost()) ||
            "objects.githubusercontent.com".equals(url.getHost()));
    }

    static MailUpdate check(String packageName, int currentCode) throws Exception {
        return parse(fetch(BASE + "mail-android.json", null, null), packageName, currentCode);
    }

    static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) result.append(String.format(Locale.ROOT, "%02x", b & 255));
        return result.toString();
    }

    static void copyVerified(InputStream input, OutputStream out, String expected, int limit) throws Exception {
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[32768];
        int length = 0, n;
        while ((n = input.read(buf)) != -1) {
            if (Thread.currentThread().isInterrupted() || n > limit - length) throw new IOException("Download interrupted or too large");
            hash.update(buf, 0, n);
            if (out != null) out.write(buf, 0, n);
            length += n;
        }
        if (length == 0 || !hex(hash.digest()).equalsIgnoreCase(expected)) throw new IOException("APK digest mismatch");
    }

    void download(File output) throws Exception {
        try (FileOutputStream stream = new FileOutputStream(output)) {
            fetch(url, stream, sha256);
            stream.getFD().sync();
        }
    }

    private static JSONObject fetch(String asset, OutputStream out, String expected) throws Exception {
        // The initial asset name is derived from the validated version. Never follow a feed-supplied URL.
        URL url = new URL(asset);
        for (int i = 0; i < 4; ++i) {
            if (i > 0 && !isReleaseUrl(url)) throw new IOException("Unexpected release host");
            HttpsURLConnection conn = (HttpsURLConnection)url.openConnection();
            try {
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(10000);
                conn.setRequestProperty("User-Agent", "MailBebest Android");
                int status = conn.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.isEmpty()) throw new IOException("Missing redirect");
                    url = new URL(url, location);
                    continue;
                }
                if (status != 200) throw new IOException("No Android release");
                if (out == null) return MailClient.json(MailClient.readLimited(conn.getInputStream(), 8192));
                if (conn.getContentLengthLong() > MAX_APK) throw new IOException("APK too large");
                try (InputStream input = conn.getInputStream()) { copyVerified(input, out, expected, MAX_APK); }
                return null;
            } finally { conn.disconnect(); }
        }
        throw new IOException("Too many redirects");
    }
}
