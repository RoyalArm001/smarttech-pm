using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;

namespace MailBebest;

internal sealed class DesktopOptions
{
    const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    static string FilePath => Path.Combine(Program.Data, "settings.json");
    public bool Tray { get; set; } = true;
    public bool Notify { get; set; } = true;
    public bool DarkTheme { get; set; } = false;
    public string SyncMode { get; set; } = "push";
    public bool SetupCompleted { get; set; } = false;

    internal TimeSpan SyncInterval => SyncMode switch {
        "fetch" => TimeSpan.FromSeconds(60),
        "manual" => TimeSpan.FromSeconds(60),
        _ => TimeSpan.FromSeconds(15),
    };
    internal bool AutoSyncEnabled => !string.Equals(SyncMode, "manual", StringComparison.OrdinalIgnoreCase);

    public static DesktopOptions Read()
    {
        try { return JsonSerializer.Deserialize<DesktopOptions>(File.ReadAllText(FilePath)) ?? new(); }
        catch { return new(); }
    }

    public void Edit(Window owner, Action? onSaved = null)
    {
        var panel = new StackPanel { Margin = new Thickness(25) };
        var dialog = new Window { Title = "Կարգավորումներ", Content = panel, Owner = owner,
            SizeToContent = SizeToContent.WidthAndHeight, ResizeMode = ResizeMode.NoResize,
            WindowStartupLocation = WindowStartupLocation.CenterOwner, FontSize = 14 };
        CheckBox Option(string label, bool value)
        {
            var box = new CheckBox { Content = label, IsChecked = value, Margin = new Thickness(0,8,0,10) };
            panel.Children.Add(box); return box;
        }
        var tray = Option("Փակելիս թողնել ծանուցումների գոտում", Tray);
        var notify = Option("Ծանուցել նոր նամակների և թարմացումների մասին", Notify);
        var dark = Option("Մութ թեմա (Dark mode)", DarkTheme);
        panel.Children.Add(new TextBlock { Text = "Համաժամացում և ծանուցումներ", Margin = new Thickness(0, 6, 0, 4), FontWeight = FontWeights.SemiBold });
        var syncCombo = new ComboBox { Margin = new Thickness(0, 0, 0, 10), Padding = new Thickness(8, 5, 8, 5) };
        syncCombo.Items.Add(new ComboBoxItem { Tag = "push", Content = "Direct Push (ակնթարթային՝ 15 վրկ)" });
        syncCombo.Items.Add(new ComboBoxItem { Tag = "fetch", Content = "Frequent Fetch (հաճախակի՝ 1 րոպե)" });
        syncCombo.Items.Add(new ComboBoxItem { Tag = "manual", Content = "Manual (միայն ձեռքով թարմացնելիս)" });
        syncCombo.SelectedItem = syncCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(x => (string)x.Tag == SyncMode) ?? syncCombo.Items[0];
        panel.Children.Add(syncCombo);
        using var key = Registry.CurrentUser.OpenSubKey(RunPath);
        var launch = Option("Գործարկել Windows-ի հետ", key?.GetValue("MailBebest") != null);
        var save = new Button { Content = "Պահպանել", Style = (Style)owner.Resources["Blue"], Margin = new Thickness(0,14,0,0) };
        save.Click += (_, _) => {
            try {
                Tray = tray.IsChecked == true; Notify = notify.IsChecked == true; DarkTheme = dark.IsChecked == true;
                SyncMode = (syncCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "push";
                new Vault(Program.Data).Prepare();
                File.WriteAllText(FilePath, JsonSerializer.Serialize(this));
                using var run = Registry.CurrentUser.CreateSubKey(RunPath);
                if (launch.IsChecked == true) run.SetValue("MailBebest", "\"" + Environment.ProcessPath + "\"");
                else run.DeleteValue("MailBebest", false);
                onSaved?.Invoke();
                dialog.Close();
            } catch { MessageBox.Show(dialog, "Չհաջողվեց պահպանել կարգավորումները։"); }
        };
        panel.Children.Add(save); dialog.ShowDialog();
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
        using var run = Registry.CurrentUser.OpenSubKey(RunPath, true);
        run?.DeleteValue("MailBebest", false);
        var vault = new Vault(Program.Data);
        vault.Remove("session"); vault.Remove("binding"); vault.Remove("inbox"); vault.Remove("direct_accounts");
        var workDir = Path.Combine(Program.Data, "Work");
        if (Directory.Exists(workDir)) Directory.Delete(workDir, true);
        if (File.Exists(FilePath)) File.Delete(FilePath);
    }
}
