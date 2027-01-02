package com.royalarm.mailbebest;

import java.io.*;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

// Independent of Android so the release catalog can also be exercised by the JVM test.
final class Ui {
    private static volatile JSONObject labels;
    private static volatile String language = "hy";

    static void load(InputStream input) {
        try (Reader reader = new InputStreamReader(input, StandardCharsets.UTF_8)) {
            StringBuilder text = new StringBuilder();
            char[] buf = new char[4096];
            int n;
            while ((n = reader.read(buf)) != -1) text.append(buf, 0, n);
            labels = new JSONObject(text.toString());
        } catch (Exception ex) { throw new IllegalStateException("Invalid native UI catalog", ex); }
    }

    static String language() { return language; }
    static void select(String code) {
        language = "ru".equals(code) || "en".equals(code) ? code : "hy";
    }

    static String t(String key) {
        JSONObject row = labels.optJSONObject(key);
        return row == null ? key : row.optString(language, row.optString("hy", key));
    }
}
