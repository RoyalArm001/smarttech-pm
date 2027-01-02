package com.royalarm.mailbebest;

import android.Manifest;
import android.app.*;
import android.app.job.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.os.Build;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import org.json.JSONArray;

final class AppAlerts {
    private static final String CHANNEL = "bebest_activity";
    private static final int JOB = 482, MAIL = 483, PM = 484;

    static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("alert_options", Context.MODE_PRIVATE);
    }

    private static SharedPreferences markers(Context context) {
        return context.getSharedPreferences("alert_markers", Context.MODE_PRIVATE);
    }

    static boolean allowed(Context c) {
        if (Build.VERSION.SDK_INT >= 33 &&
            c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            return false;
        NotificationManager manager = c.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
        return manager.areNotificationsEnabled() &&
            (channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
    }

    static boolean enabled(Context c) {
        return preferences(c).getBoolean("enabled", false) && allowed(c);
    }

    static void choose(Context c, boolean enabled) {
        preferences(c).edit().putBoolean("enabled", enabled).apply();
        if (!enabled) {
            markers(c).edit().clear().apply();
            c.getSystemService(NotificationManager.class).cancelAll();
        }
        schedule(c);
    }

    static void schedule(Context c) {
        JobScheduler scheduler = c.getSystemService(JobScheduler.class);
        if (!enabled(c)) {
            if (scheduler.getPendingJob(JOB) != null) scheduler.cancel(JOB);
            return;
        }
        NotificationChannel channel = new NotificationChannel(CHANNEL, Ui.t("notifications"),
            NotificationManager.IMPORTANCE_DEFAULT);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        c.getSystemService(NotificationManager.class).createNotificationChannel(channel);
        if (scheduler.getPendingJob(JOB) == null) {
            scheduler.schedule(new JobInfo.Builder(JOB, new ComponentName(c, AlertJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15 * 60_000L).build());
        }
    }

    static void clearMail(Context c) {
        SharedPreferences data = markers(c);
        SharedPreferences.Editor editor = data.edit();
        for (String key : data.getAll().keySet()) if (key.startsWith("mail:")) editor.remove(key);
        editor.apply();
        c.getSystemService(NotificationManager.class).cancel(MAIL);
    }

    static synchronized void observe(Context c, boolean pm, String scope, JSONArray rows) {
        if (!enabled(c) || scope.isEmpty() || rows == null) return;
        SharedPreferences data = markers(c);
        String key;
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256")
                .digest(("bebest-alert:" + scope).getBytes(StandardCharsets.UTF_8));
            key = (pm ? "pm:" : "mail:") + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        } catch (java.security.NoSuchAlgorithmException impossible) { return; }
        long previous = data.getLong(key, -1);
        AlertState change = new AlertState(previous, rows, pm);
        if (change.latest == previous) return;
        SharedPreferences.Editor update = data.edit();
        if (pm && previous < 0) {
            for (String old : data.getAll().keySet()) if (old.startsWith("pm:")) update.remove(old);
            c.getSystemService(NotificationManager.class).cancel(PM);
        }
        update.putLong(key, change.latest).apply();
        if (!change.notify) return;
        int id = pm ? PM : MAIL;
        Intent open = new Intent(c, pm ? PmActivity.class : MailActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent target = PendingIntent.getActivity(c, id, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification alert = new Notification.Builder(c, CHANNEL)
            .setSmallIcon(R.drawable.ic_bell).setColor(0xff215be4)
            .setContentTitle(pm ? "Bebest PM" : "Mail Bebest")
            .setContentText(Ui.t(pm ? "alertPm" : "youHaveNewMail"))
            .setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(true)
            .setContentIntent(target).build();
        try {
            if (Build.VERSION.SDK_INT < 33 ||
                c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
                c.getSystemService(NotificationManager.class).notify(id, alert);
        } catch (SecurityException ignored) { /* Permission changed during sync. */ }
    }
}
