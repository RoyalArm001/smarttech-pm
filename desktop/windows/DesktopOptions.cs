using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32;

namespace MailBebest;

internal sealed class DesktopOptions
{
    internal const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    static string FilePath => Path.Combine(Program.Data, "settings.json");
    public bool Tray { get; set; } = true;
    public bool Notify { get; set; } = true;
    public string AppLanguage { get; set; } = "";
    public bool DarkTheme { get; set; } = false;
    public string SyncMode { get; set; } = "push";
    public string SyncPeriod { get; set; } = "2w";
    public bool SyncContactsFromDb { get; set; } = true;
    public string LockPasscodeSalt { get; set; } = "";
    public string LockPasscodeHash { get; set; } = "";
    public bool SetupCompleted { get; set; } = false;

    internal TimeSpan SyncInterval => SyncMode switch {
        "fetch" => TimeSpan.FromSeconds(60),
        "manual" => TimeSpan.FromSeconds(60),
        _ => TimeSpan.FromSeconds(15),
    };
    internal bool AutoSyncEnabled => !string.Equals(SyncMode, "manual", StringComparison.OrdinalIgnoreCase);

    internal int SyncPageSize => SyncPeriod switch {
        "1m" => 50,
        "3m" => 80,
        "all" => 100,
        _ => 30,
    };

    internal string SyncPeriodLabel => SyncPeriod switch {
        "1m" => Ui.T("oneMonth"),
        "3m" => Ui.T("threeMonths"),
        "all" => Ui.T("fullRange"),
        _ => Ui.T("twoWeeks"),
    };

    internal bool HasPasscode => !string.IsNullOrEmpty(LockPasscodeSalt) && !string.IsNullOrEmpty(LockPasscodeHash);

    internal void SetPasscode(string pin)
    {
        string clean = (pin ?? "").Trim();
        if (clean.Length < 4) throw new ArgumentException(Ui.T("pinMustBeAtLeast4"));
        byte[] salt = RandomNumberGenerator.GetBytes(16);
        byte[] hash = Rfc2898DeriveBytes.Pbkdf2(clean, salt, 100_000, HashAlgorithmName.SHA256, 32);
        LockPasscodeSalt = Convert.ToBase64String(salt);
        LockPasscodeHash = Convert.ToBase64String(hash);
    }

    internal void ClearPasscode()
    {
        LockPasscodeSalt = "";
        LockPasscodeHash = "";
    }

    internal bool VerifyPasscode(string pin)
    {
        if (!HasPasscode) return true;
        try {
            byte[] salt = Convert.FromBase64String(LockPasscodeSalt);
            byte[] expected = Convert.FromBase64String(LockPasscodeHash);
            byte[] actual = Rfc2898DeriveBytes.Pbkdf2((pin ?? "").Trim(), salt, 100_000, HashAlgorithmName.SHA256, 32);
            return CryptographicOperations.FixedTimeEquals(actual, expected);
        } catch { return false; }
    }

    internal static bool IsLaunchWithWindowsEnabled()
    {
        try {
            using var key = Registry.CurrentUser.OpenSubKey(RunPath);
            return key?.GetValue("MailBebest") != null;
        } catch { return false; }
    }

    internal static void SetLaunchWithWindows(bool enabled)
    {
        using var run = Registry.CurrentUser.CreateSubKey(RunPath);
        if (enabled && !string.IsNullOrWhiteSpace(Environment.ProcessPath))
            run.SetValue("MailBebest", "\"" + Environment.ProcessPath + "\"");
        else
            run.DeleteValue("MailBebest", false);
    }

    public static DesktopOptions Read()
    {
        try { return JsonSerializer.Deserialize<DesktopOptions>(File.ReadAllText(FilePath)) ?? new(); }
        catch { return new(); }
    }

    public void SaveQuietly()
    {
        try {
            new Vault(Program.Data).Prepare();
            File.WriteAllText(FilePath, JsonSerializer.Serialize(this));
        } catch { /* ignore */ }
    }

    public static void Uninstall()
    {
        try {
            using var run = Registry.CurrentUser.OpenSubKey(RunPath, true);
            run?.DeleteValue("MailBebest", false);
        } catch { /* ignore */ }
        var vault = new Vault(Program.Data);
        vault.Remove("session"); vault.Remove("binding"); vault.Remove("inbox"); vault.Remove("direct_accounts");
        var workDir = Path.Combine(Program.Data, "Work");
        if (Directory.Exists(workDir)) Directory.Delete(workDir, true);
        if (File.Exists(FilePath)) File.Delete(FilePath);
    }
}
