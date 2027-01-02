package com.royalarm.mailbebest;

import android.app.*;
import android.app.job.*;
import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.widget.Toast;
import java.io.*;
import java.lang.ref.WeakReference;
import java.security.MessageDigest;
import java.util.concurrent.*;
import org.json.JSONObject;

// Shared by the two activities and the periodic job. Only private, verified self-updates are staged.
public final class ApkUpdater extends BroadcastReceiver {
    private static final int JOB = 590;
    private static final long PERIOD = 6 * 3600000L;
    private static final ExecutorService queue = Executors.newSingleThreadExecutor();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static volatile WeakReference<SuiteActivity> current = new WeakReference<>(null);
    private static volatile MailUpdate ready;
    static volatile boolean composing;
    private static final String CERT = "333e2abd7a219e9d1c265f3909f3413b15f89458d77abcaf4d3e2ac20e4425c4";

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("apk_updates", Context.MODE_PRIVATE);
    }

    static void resume(SuiteActivity page) {
        current = new WeakReference<>(page);
        JobScheduler scheduler = page.getSystemService(JobScheduler.class);
        JobInfo existing = scheduler.getPendingJob(JOB);
        if (existing == null || existing.getNetworkType() != JobInfo.NETWORK_TYPE_ANY)
            scheduler.schedule(new JobInfo.Builder(JOB, new ComponentName(page, CheckJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPeriodic(PERIOD).build());
        page.displayUpdate(ready);
        if (page.waitingForInstall) {
            page.waitingForInstall = false;
            if (page.getPackageManager().canRequestPackageInstalls() && ready != null) {
                install(page); return;
            }
        }
        check(page, false);
    }
    static void pause(SuiteActivity page) {
        if (current.get() == page) current.clear();
    }

    private static void feedback(String key) {
        main.post(() -> {
            SuiteActivity page = current.get();
            if (page != null) Toast.makeText(page, Ui.t(key), Toast.LENGTH_LONG).show();
        });
    }
    static void check(Context context, boolean manual) {
        Context app = context.getApplicationContext();
        queue.execute(() -> refresh(app, manual));
    }
    private static File file(Context c) { return new File(c.getCacheDir(), "bebest-update.apk"); }

    private static void refresh(Context c, boolean manual) {
        SharedPreferences p = prefs(c);
        File apk = file(c);
        try {
            int installed = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionCode;
            if (ready == null && apk.isFile()) {
                try {
                    MailUpdate cached = MailUpdate.parse(new JSONObject(p.getString("release", "{}")), c.getPackageName(), installed);
                    if (cached == null) {
                        apk.delete();
                        p.edit().remove("release").remove("needsTap").remove("installSession").apply();
                    }
                    else { verify(c, cached, apk); ready = cached; }
                } catch (Exception invalid) { apk.delete(); }
            }
            long wait = p.getLong("next", 0) - System.currentTimeMillis();
            if (!manual && wait > 0 && wait <= PERIOD && (ready != null || !p.contains("release"))) return;
            MailUpdate release = MailUpdate.check(c.getPackageName(), installed);
            if (release == null) {
                ready = null;
                p.edit().remove("release").remove("needsTap").apply();
                apk.delete();
                if (manual) feedback("youHaveTheLatestVersion");
            } else if (ready == null || !ready.sha256.equals(release.sha256) || ready.code != release.code) {
                File part = new File(c.getCacheDir(), "bebest-update.part");
                try {
                    release.download(part);
                    verify(c, release, part);
                    if (!part.renameTo(apk)) throw new IOException("Cannot stage APK");
                    String metadata = new JSONObject().put("packageName", c.getPackageName())
                        .put("versionCode", release.code).put("versionName", release.version)
                        .put("sha256", release.sha256).toString();
                    p.edit().putString("release", metadata).apply();
                    ready = release;
                } finally { part.delete(); }
            }
            p.edit().putLong("next", System.currentTimeMillis() + PERIOD).apply();
        } catch (Exception failure) {
            p.edit().putLong("next", System.currentTimeMillis() + 1800000L).apply();
            if (manual) feedback("couldNotCheckForUpdates");
        } finally {
            main.post(() -> {
                SuiteActivity page = current.get();
                if (page != null) {
                    page.displayUpdate(ready);
                    if (manual && ready != null) options(page);
                }
            });
        }
    }

    private static void verify(Context c, MailUpdate release, File apk) throws Exception {
        try (InputStream input = new FileInputStream(apk)) {
            MailUpdate.copyVerified(input, null, release.sha256, MailUpdate.MAX_APK);
        }
        PackageManager pm = c.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo info = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        PackageInfo installed = pm.getPackageInfo(c.getPackageName(), flags);
        if (info == null || !installed.packageName.equals(info.packageName) ||
            !release.version.equals(info.versionName) || info.versionCode != release.code ||
            info.versionCode <= installed.versionCode || (Build.VERSION.SDK_INT >= 28 &&
                (info.getLongVersionCode() != release.code || info.getLongVersionCode() <= installed.getLongVersionCode())) ||
            (info.applicationInfo.flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0)
            throw new IOException("Invalid self-update");
        for (PackageInfo pkg : new PackageInfo[]{installed, info}) {
            Signature[] signers = Build.VERSION.SDK_INT >= 28 ? pkg.signingInfo.getApkContentsSigners() : pkg.signatures;
            if (signers == null || signers.length != 1 ||
                !CERT.equals(MailUpdate.hex(MessageDigest.getInstance("SHA-256").digest(signers[0].toByteArray()))))
                throw new IOException("Unexpected app signer");
        }
    }

    static void options(SuiteActivity page) {
        MailUpdate release = ready;
        SharedPreferences p = prefs(page);
        android.widget.CheckBox auto = new android.widget.CheckBox(page);
        auto.setText(Ui.t("autoInstall"));
        auto.setChecked(p.getBoolean("auto", true));
        auto.setPadding(12, 16, 24, 16);
        auto.setOnCheckedChangeListener((b, checked) -> {
            p.edit().putBoolean("auto", checked).remove("needsTap").apply();
            if (checked && !page.getPackageManager().canRequestPackageInstalls()) permission(page, false);
        });
        new AlertDialog.Builder(page).setTitle(release == null ? Ui.t("checkForAppUpdates") : "Bebest PM V" + release.version)
            .setMessage(Ui.t(release == null ? "autoInstallHint" : "installUpdateHint"))
            .setView(auto).setNegativeButton(Ui.t("close"), null)
            .setPositiveButton(Ui.t(release == null ? "checkForUpdates" : "installUpdate"), (d, which) -> {
                if (release == null) check(page, true);
                else if (page.getPackageManager().canRequestPackageInstalls()) install(page);
                else permission(page, true);
            }).show();
    }

    private static void permission(SuiteActivity page, boolean installAfter) {
        page.waitingForInstall = installAfter;
        try { page.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + page.getPackageName()))); }
        catch (ActivityNotFoundException missing) {
            page.waitingForInstall = false;
            feedback("updateInstallError");
        }
    }

    private static void install(Context c) {
        Context app = c.getApplicationContext();
        queue.execute(() -> {
            try { commit(app, false); }
            catch (Exception error) { feedback("updateInstallError"); }
        });
    }

    private static void commit(Context c, boolean automatic) throws Exception {
        MailUpdate release = ready;
        if (release == null || composing || !c.getPackageManager().canRequestPackageInstalls()) return;
        SharedPreferences p = prefs(c);
        boolean unattended = Build.VERSION.SDK_INT >= 31 && p.getBoolean("auto", true)
            && p.getInt("needsTap", 0) != release.code;
        if (automatic && (!unattended || current.get() != null)) return;
        PackageInstaller installer = c.getPackageManager().getPackageInstaller();
        int previous = p.getInt("installSession", -1);
        if (previous >= 0 && installer.getSessionInfo(previous) != null) {
            if (System.currentTimeMillis() - p.getLong("started", 0) < 600000L) return;
            installer.abandonSession(previous);
        }
        verify(c, release, file(c));
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(c.getPackageName());
        params.setSize(file(c).length());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(unattended ?
            PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED : PackageInstaller.SessionParams.USER_ACTION_REQUIRED);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (InputStream input = new FileInputStream(file(c));
                 OutputStream output = session.openWrite("base.apk", 0, file(c).length())) {
                MailUpdate.copyVerified(input, output, release.sha256, MailUpdate.MAX_APK);
                session.fsync(output);
            }
            if (automatic && (current.get() != null || !p.getBoolean("auto", true) || composing)) {
                session.abandon(); return;
            }
            Intent result = new Intent(c, ApkUpdater.class).setAction(c.getPackageName() + ".SELF_UPDATE");
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent callback = PendingIntent.getBroadcast(c, id, result, flags);
            p.edit().putInt("installSession", id).putInt("installCode", release.code)
                .putLong("started", System.currentTimeMillis()).apply();
            session.commit(callback.getIntentSender());
        } catch (Exception failure) {
            installer.abandonSession(id);
            throw failure;
        }
    }

    @Override public void onReceive(Context c, Intent intent) {
        if (!(c.getPackageName() + ".SELF_UPDATE").equals(intent.getAction())) return;
        SharedPreferences p = prefs(c);
        int id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        if (id < 0 || id != p.getInt("installSession", -1)) return;
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            p.edit().putInt("needsTap", p.getInt("installCode", 0)).apply();
            SuiteActivity page = current.get();
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (page != null && confirm != null && !composing) {
                try { page.startActivity(confirm); return; }
                catch (ActivityNotFoundException ignored) {}
            }
            try { c.getPackageManager().getPackageInstaller().abandonSession(id); }
            catch (RuntimeException ignored) {}
        } else if (status == PackageInstaller.STATUS_SUCCESS) {
            ready = null;
            file(c).delete();
            p.edit().remove("release").remove("needsTap").remove("next").apply();
        } else {
            p.edit().putInt("needsTap", p.getInt("installCode", 0)).apply();
            feedback("updateInstallError");
        }
        p.edit().remove("installSession").apply();
    }

    public static final class CheckJob extends JobService {
        private volatile JobParameters running;
        @Override public boolean onStartJob(JobParameters params) {
            running = params;
            queue.execute(() -> {
                if (running != params) return;
                refresh(this, false);
                if (running == params) {
                    try { commit(this, true); }
                    catch (Exception ignored) { /* Keep the manual update action available. */ }
                }
                main.post(() -> {
                    if (running == params) { running = null; jobFinished(params, false); }
                });
            });
            return true;
        }
        @Override public boolean onStopJob(JobParameters params) {
            if (running == params) running = null;
            return true;
        }
    }
}
