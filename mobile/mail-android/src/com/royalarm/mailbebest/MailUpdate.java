package com.royalarm.mailbebest;

import java.io.IOException;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

// Stable release asset, independent of the PM latest-release pointer and its version.
final class MailUpdate {
    static final String BASE = "https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-android/";
    final String version, url;

    private MailUpdate(String version) {
        this.version = version;
        this.url = BASE + "MailBebest-V" + version + ".apk";
    }

    static MailUpdate parse(JSONObject info, String packageName, int currentCode) throws Exception {
        String name = info.getString("versionName");
        int code = info.getInt("versionCode");
        if (!packageName.equals(info.getString("packageName")) || !name.matches("[1-9][0-9]{0,6}\\.[0-9]")
                || code != Integer.parseInt(name.replace(".", "")))
            throw new IOException("Invalid Android release");
        return code > currentCode ? new MailUpdate(name) : null;
    }

    static MailUpdate check(String packageName, int currentCode) throws Exception {
        // Anonymous request only. Do not send Smart Tech credentials, even on redirects.
        URL url = new URL(BASE + "mail-android.json");
        for (int i = 0; i < 4; ++i) {
            String host = url.getHost();
            if (!"https".equals(url.getProtocol()) || url.getUserInfo() != null || url.getPort() != -1 ||
                !(host.equals("github.com") || host.endsWith(".githubusercontent.com")))
                throw new IOException("Unexpected release host");
            HttpsURLConnection conn = (HttpsURLConnection)url.openConnection();
            try {
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(10000);
                conn.setRequestProperty("User-Agent", "MailBebest Android");
                int status = conn.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    url = new URL(url, conn.getHeaderField("Location"));
                    continue;
                }
                if (status != 200) throw new IOException("No Android release");
                return parse(MailClient.json(MailClient.readLimited(conn.getInputStream(), 8192)), packageName, currentCode);
            } finally { conn.disconnect(); }
        }
        throw new IOException("Too many redirects");
    }
}
