package com.royalarm.mailbebest;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.view.*;
import android.widget.*;

// Both native pages share a single, optional notification choice. The PKCE window has no header.
public abstract class SuiteActivity extends android.app.Activity {
    private static final int ALERT_PERMISSION = 64;
    private AlertDialog prompt;
    boolean waitingForInstall;
    private MailUpdate available;
    private Button updateBanner;
    boolean isConsentPage() { return false; }

    final void addUpdateBanner(LinearLayout container) {
        updateBanner = new Button(this);
        updateBanner.setAllCaps(false);
        float d = getResources().getDisplayMetrics().density;
        updateBanner.setBackgroundColor(0xFFEDF4FF);
        updateBanner.setTextColor(0xFF1F6FE5);
        updateBanner.setTextSize(13);
        updateBanner.setPadding(Math.round(14 * d), Math.round(6 * d), Math.round(14 * d), Math.round(6 * d));
        updateBanner.setMinHeight(Math.round(36 * d));
        updateBanner.setMinimumHeight(Math.round(36 * d));
        updateBanner.setStateListAnimator(null);
        updateBanner.setOnClickListener(v -> ApkUpdater.options(this));
        container.addView(updateBanner, -1, -2);
        displayUpdate(available);
    }

    final void displayUpdate(MailUpdate release) {
        available = release;
        if (updateBanner == null) return;
        updateBanner.setVisibility(release == null || ApkUpdater.composing ? View.GONE : View.VISIBLE);
        if (release != null) updateBanner.setText(Ui.t("versionPrefix") + release.version + Ui.t("versionSuffix"));
    }

    final void appMenu() {
        boolean projects = this instanceof PmActivity;
        new AlertDialog.Builder(this).setTitle(Ui.t("appMenu"))
            .setItems(new String[]{projects ? "Mail Bebest" : "Bebest PM", Ui.t("notifications"), Ui.t("appUpdates")}, (d, item) -> {
                if (item == 1) alertOptions();
                else if (item == 2) ApkUpdater.options(this);
                else if (projects) PmActivity.showMail(this);
                else PmActivity.showPm(this);
            }).show();
    }

    void alertStatusChanged(boolean enabled) {}

    @Override protected void onPause() {
        ApkUpdater.pause(this);
        super.onPause();
    }

    @Override protected void onPostResume() {
        super.onPostResume();
        if (isConsentPage() || isFinishing()) return;
        ApkUpdater.resume(this);
        alertStatusChanged(AppAlerts.enabled(this));
        AppAlerts.schedule(this);
        SharedPreferences prefs = AppAlerts.preferences(this);
        if (!prefs.getBoolean("offered", false)) {
            prefs.edit().putBoolean("offered", true).apply();
            alertOptions();
        }
    }

    final void alertOptions() {
        if (isFinishing() || (prompt != null && prompt.isShowing())) return;
        boolean on = AppAlerts.enabled(this);
        boolean blocked = !AppAlerts.allowed(this) && !canRequestPermission();
        AlertDialog.Builder dialog = new AlertDialog.Builder(this)
            .setTitle(Ui.t(on ? "alertsOn" : "alertOffer"))
            .setMessage(Ui.t(blocked ? "alertBlocked" : "alertInfo"))
            .setNegativeButton(Ui.t(on ? "cancel" : "later"), null)
            .setPositiveButton(Ui.t(on ? "disableAlerts" : blocked ? "alertSettings" : "enableAlerts"),
                (d, which) -> {
                    if (on) { choose(false); return; }
                    if (canRequestPermission()) {
                        AppAlerts.preferences(this).edit().putBoolean("requested", true).apply();
                        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, ALERT_PERMISSION);
                    } else if (blocked) {
                        AppAlerts.choose(this, true);
                        openAlertSettings();
                    } else choose(true);
                });
        if (on) dialog.setNeutralButton(Ui.t("alertSettings"), (d, which) -> openAlertSettings());
        prompt = dialog.show();
    }

    private void openAlertSettings() {
        Intent target = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
        try { startActivity(target); }
        catch (ActivityNotFoundException e) {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
        }
    }

    private boolean canRequestPermission() {
        return Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            (!AppAlerts.preferences(this).getBoolean("requested", false) ||
             shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS));
    }

    private void choose(boolean on) {
        AppAlerts.choose(this, on);
        alertStatusChanged(AppAlerts.enabled(this));
        Toast.makeText(this, Ui.t(AppAlerts.enabled(this) ? "alertsOn" : "alertsOff"), Toast.LENGTH_SHORT).show();
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == ALERT_PERMISSION)
            choose(results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED);
    }

    @Override protected void onDestroy() {
        if (prompt != null) prompt.dismiss();
        super.onDestroy();
    }
}
