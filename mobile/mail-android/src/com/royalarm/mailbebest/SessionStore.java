package com.royalarm.mailbebest;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import java.nio.charset.StandardCharsets;

final class SessionStore implements MailClient.Store {
    private static final String ALIAS = "mail-session";
    private final SharedPreferences prefs;

    SessionStore(Context app) {
        prefs = app.getSharedPreferences("mail", Context.MODE_PRIVATE);
    }

    private KeyStore keys() throws Exception {
        KeyStore k = KeyStore.getInstance("AndroidKeyStore");
        k.load(null);
        return k;
    }

    public void clearSession() {
        prefs.edit().remove("iv").remove("token").remove("pkce_iv").remove("pkce_data").commit();
    }

    public void clear() {
        prefs.edit().remove("iv").remove("token").remove("direct_iv").remove("direct_accounts")
            .remove("pkce_iv").remove("pkce_data").commit();
        try { keys().deleteEntry(ALIAS); } catch (Exception ignored) {}
    }

    private SecretKey ensureKey() throws Exception {
        SecretKey key = (SecretKey)keys().getKey(ALIAS, null);
        if (key == null) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            key = generator.generateKey();
        }
        return key;
    }

    private void saveEncrypted(String dataKey, String ivKey, String plaintext) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, ensureKey());
        byte[] encrypted = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        if (!prefs.edit().putString(ivKey, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .putString(dataKey, Base64.encodeToString(encrypted, Base64.NO_WRAP)).commit())
            throw new java.io.IOException("Session storage failed");
    }

    private String readEncrypted(String dataKey, String ivKey, boolean clearOnFail) {
        if (!prefs.contains(dataKey)) return "";
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            byte[] iv = Base64.decode(prefs.getString(ivKey, ""), Base64.NO_WRAP);
            cipher.init(Cipher.DECRYPT_MODE, keys().getKey(ALIAS, null), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(Base64.decode(prefs.getString(dataKey, ""), Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception ex) {
            if (clearOnFail) clearSession();
            return "";
        }
    }

    public void save(String token) throws Exception { saveEncrypted("token", "iv", token); }

    public String read() { return readEncrypted("token", "iv", true); }

    public void saveDirectAccounts(String json) throws Exception { saveEncrypted("direct_accounts", "direct_iv", json); }

    public String readDirectAccounts() { return readEncrypted("direct_accounts", "direct_iv", false); }

    public void savePendingAuth(String json) {
        try { saveEncrypted("pkce_data", "pkce_iv", json); } catch (Exception ignored) {}
    }

    public String readPendingAuth() { return readEncrypted("pkce_data", "pkce_iv", false); }

    public void clearPendingAuth() { prefs.edit().remove("pkce_data").remove("pkce_iv").commit(); }

    public void saveSyncMode(String mode) { prefs.edit().putString("sync_mode", mode).apply(); }

    public String readSyncMode() { return prefs.getString("sync_mode", "push"); }

    public void setSetupCompleted(boolean done) { prefs.edit().putBoolean("setup_done", done).apply(); }

    public boolean isSetupCompleted() { return prefs.getBoolean("setup_done", false); }
}
