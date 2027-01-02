using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using Velopack;
using Forms = System.Windows.Forms;

namespace MailBebest;

internal sealed record Account(string Id, string Email, bool IsDirect = false)
{
    public string Query => IsDirect || Id == "" ? "" : "accountId=" + Uri.EscapeDataString(Id);
    public string Url(string path, string args = "") =>
        path + "?" + string.Join("&", new[] { Query, args }.Where(s => s.Length > 0));
    public override string ToString() => IsDirect ? $"{Email} (IMAP)" : Email;
}

internal sealed record Folder(string Path, string Role, string OriginalLabel, string Icon, string Badge)
{
    public static Folder Read(JsonNode? row)
    {
        var path = row.Str("path");
        var role = path.Equals("INBOX", StringComparison.OrdinalIgnoreCase) ? "inbox" : row.Str("role");
        var glyph = role switch {
            "inbox" => "\uE715", "sent" => "\uE724", "drafts" => "\uE70F",
            "trash" => "\uE74D", "archive" => "\uE7B8", "junk" => "\uE7BA", _ => "\uE8B7"
        };
        var label = row.Str("displayName") is { Length: >0 } name ? name : path;
        return new(path, role, label, glyph, row.Str("unseen") is "" or "0" ? "" : row.Str("unseen"));
    }
    public string Label => Role switch {
        "inbox" or "sent" or "drafts" or "trash" or "archive" => Ui.T(Role),
        "junk" => Ui.T("spam"),
        _ => OriginalLabel
    };
    public Visibility BadgeVisibility => Badge == "" ? Visibility.Collapsed : Visibility.Visible;
}

internal sealed record Letter(JsonNode Row, bool Outgoing)
{
    public string Id => Row.Str("uid");
    public string Sender => Name(Row.Items(Outgoing ? "to" : "from").FirstOrDefault());
    public string Initial => Sender.Length == 0 ? "@" : System.Globalization.StringInfo.GetNextTextElement(Sender).ToUpperInvariant();
    public string Tint => (Initial[0] % 5) switch {
        0 => "#FDE8CC", 1 => "#D8E8FF", 2 => "#D6F3EF", 3 => "#FBE0EB", _ => "#E8E2FF"
    };
    public static string Name(JsonNode? address) => address.Str("name") is {Length: >0} name ? name : address.Str("address");
    public string Subject => (Row.Yes("flagged") ? "★  " : "") +
        (Row.Str("subject") is {Length: >0} subject ? subject : Ui.T("noSubject"));
    public string Clip => Row.Yes("hasAttachments") ? "📎" : "";
    public string Time => DateTimeOffset.TryParse(Row.Str("dateIso"), out var date)
        ? date.LocalDateTime.ToString(date.LocalDateTime.Date == DateTime.Today ? "HH:mm" : "dd.MM.yy") : "";
    public FontWeight Weight => Row.Yes("seen") ? FontWeights.Normal : FontWeights.Bold;
    public Visibility Dot => Row.Yes("seen") ? Visibility.Hidden : Visibility.Visible;
    public string PreviewText => (Row.Str("preview") is { Length: > 0 } preview ? preview : Row.Str("snippet")).Trim();
    public Visibility PreviewVisibility => PreviewText == "" ? Visibility.Collapsed : Visibility.Visible;
}

public partial class MainWindow : Window
{
    const string Feed = "https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-windows/";
    static readonly Regex SafeLinkRe = new(@"https://[^\s<>\""'()]+", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    readonly MailApi api;
    readonly bool testing;
    readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(60) };
    readonly DesktopOptions preferences;
    readonly Forms.NotifyIcon? tray;
    Account? account;
    JsonNode? latestSignature;
    List<Letter> allRows = [];
    string mailbox = "INBOX", search = "", listFilter = "all", activeModule = "mail";
    int page = 1, revision, readId, toastRevision;
    bool updatingList, loading, closing, checking, offline, preCaching;
    bool busy {
        get => loading;
        set {
            loading = value;
            Folders.IsEnabled = Accounts.IsEnabled = !value;
            NewMail.IsEnabled = !value && account != null && !offline;
        }
    }
    JsonNode? current;
    DateTime checkAgain;
    string offeredVersion = "";
    CancellationTokenSource? browserAuthCts;
    bool manualModeActive, autoSignature, settingSignature;
    DirectAccountConfig? pendingSender;
    string pendingLaunchArg;

    internal MainWindow(MailApi api, bool testing = false, string launchArg = "")
    {
        this.api = api;
        this.testing = testing;
        this.pendingLaunchArg = launchArg ?? "";
        InitializeComponent();
        preferences = testing ? new() : DesktopOptions.Read();
        Ui.Apply(testing ? "hy" : preferences.AppLanguage, Resources);
        AppLanguage.SelectedValue = Ui.Language;
        AppLanguage.SelectionChanged += ChangeAppLanguage;
        activeModule = "mail";
        timer.Interval = preferences.SyncInterval;
        ApplyTheme(preferences.DarkTheme);
        UpdateFilterButtons();
        UpdateRailButtons();
        UpdateSyncPeriodLabel();
        ApplySignInModeUi();
        UpdateSyncModeUi();
        var v = Assembly.GetExecutingAssembly().GetName().Version!;
        Title = Version.Text = $"Bebest PM V{v.Major}.{v.Minor}";
        LoginVersion.Text = $"bebest.am    ·    V{v.Major}.{v.Minor}";
        ShowSection(!testing && !pendingLaunchArg.StartsWith("mailbebest://", StringComparison.OrdinalIgnoreCase));
        if (testing) return;

        tray = new Forms.NotifyIcon {
            Icon = System.Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath!),
            Text = "Bebest PM", Visible = true, ContextMenuStrip = new Forms.ContextMenuStrip()
        };
        tray.ContextMenuStrip.Items.Add(Ui.T("openMail"), null, (_, _) => { Restore(); ShowSection(false); SwitchModule("mail"); });
        tray.ContextMenuStrip.Items.Add("Bebest PM", null, (_, _) => { Restore(); ShowSection(true); });
        tray.ContextMenuStrip.Items.Add(Ui.T("lockPin"), null, (_, _) => LockWorkspaceIfConfigured());
        tray.ContextMenuStrip.Items.Add(Ui.T("exit"), null, (_, _) => { if (IsEnabled) { closing = true; Close(); } });
        tray.DoubleClick += (_, _) => Restore();
        tray.BalloonTipClicked += (_, _) => Restore();
        Closing += (_, e) => {
            if (KeepInTray(closing, preferences.Tray, api.HasAnyAccount || pm?.CoreWebView2 != null)) { e.Cancel = true; Hide(); }
        };
        Closed += (_, _) => { DisposePm(); browserAuthCts?.Cancel(); timer.Stop(); tray.Visible = false; tray.Dispose(); };
        timer.Tick += async (_, _) => {
            if (!busy && IsEnabled && Workspace.Visibility == Visibility.Visible && api.HasAnyAccount && preferences.AutoSyncEnabled)
                await Run(() => Sync(true));
            if (IsEnabled && DateTime.UtcNow >= checkAgain) await Updates(false);
        };
        Loaded += async (_, _) => {
            timer.Start();
            _ = Updates(false);
            if (!string.IsNullOrWhiteSpace(pendingLaunchArg)) ApplyLaunchStateBeforeLoad(pendingLaunchArg);
            if (preferences.HasPasscode) {
                Suite.Visibility = Visibility.Collapsed;
                PasscodeOverlay.Visibility = Visibility.Visible;
                PasscodeInput.Focus();
            } else {
                SplashOverlay.Visibility = Visibility.Visible;
                await Task.Delay(240);
                SplashOverlay.Visibility = Visibility.Collapsed;
            }
            if (!preferences.HasPasscode && PmPanel.IsVisible) _ = LoadPm();
            if (api.HasAnyAccount) {
                Remember.IsChecked = true;
                await Run(() => Sync(false));
                if (!string.IsNullOrWhiteSpace(pendingLaunchArg)) HandleLaunchArgument(pendingLaunchArg);
                pendingLaunchArg = "";
            } else {
                Email.Focus();
            }
        };
        PreviewKeyDown += (_, e) => {
            if (!Workspace.IsVisible || PasscodeOverlay.IsVisible) return;
            if (e.Key == Key.F5) { RefreshClick(this, new()); e.Handled = true; return; }
            if (e.Key == Key.Delete && current != null && !Query.IsKeyboardFocused && activeModule == "mail") { DeleteClick(this, new()); e.Handled = true; return; }
            if (Keyboard.Modifiers == (ModifierKeys.Control | ModifierKeys.Shift) && e.Key == Key.R && current != null && !offline && activeModule == "mail") {
                ReplyAllClick(this, new()); e.Handled = true; return;
            }
            if (Keyboard.Modifiers != ModifierKeys.Control) return;
            if (e.Key == Key.N && NewMail.IsEnabled) { ComposeClick(this, new()); e.Handled = true; }
            if (e.Key == Key.F) {
                if (activeModule == "contacts") { ContactSearchBox.Focus(); ContactSearchBox.SelectAll(); }
                else { Query.Focus(); Query.SelectAll(); }
                e.Handled = true;
            }
            if (e.Key == Key.R && current != null && !offline && activeModule == "mail") { ReplyClick(this, new()); e.Handled = true; }
            if (e.Key == Key.U && current != null && !offline && activeModule == "mail") { SeenClick(this, new()); e.Handled = true; }
            if (e.Key == Key.L && preferences.HasPasscode) { LockWorkspaceIfConfigured(); e.Handled = true; }
        };
    }

    internal static bool KeepInTray(bool exiting, bool enabled, bool signedIn) =>
        !exiting && enabled && signedIn;

    internal void ApplyTheme(bool dark)
    {
        void Set(string key, byte r, byte g, byte b) => Resources[key] = new SolidColorBrush(Color.FromRgb(r, g, b));
        if (dark) {
            Set("AppBg", 15, 20, 29);
            Set("RailBg", 19, 25, 36);
            Set("HeaderBg", 21, 28, 40);
            Set("CardBg", 26, 33, 47);
            Set("InputBg", 35, 44, 62);
            Set("TextBrush", 241, 245, 249);
            Set("SubTextBrush", 182, 196, 218);
            Set("muted", 138, 155, 180);
            Set("LineBrush", 44, 54, 72);
            Set("HoverBrush", 40, 55, 84);
            Set("RowHoverBrush", 33, 42, 59);
            Set("RowSelectBrush", 35, 62, 114);
            Set("StatusBarBg", 17, 22, 31);
            Set("AccentBrush", 59, 130, 246);
            Set("AccentHoverBrush", 37, 99, 235);
            Set("AccentSoftBrush", 29, 49, 86);
            Set("ScrollThumbBrush", 72, 89, 118);
            ThemeButton.Content = "☀";
        } else {
            Set("AppBg", 243, 246, 251);
            Set("RailBg", 233, 239, 249);
            Set("HeaderBg", 255, 255, 255);
            Set("CardBg", 255, 255, 255);
            Set("InputBg", 242, 245, 250);
            Set("TextBrush", 20, 31, 51);
            Set("SubTextBrush", 71, 88, 115);
            Set("muted", 105, 120, 145);
            Set("LineBrush", 222, 229, 240);
            Set("HoverBrush", 224, 235, 255);
            Set("RowHoverBrush", 241, 245, 253);
            Set("RowSelectBrush", 223, 235, 255);
            Set("StatusBarBg", 236, 241, 248);
            Set("AccentBrush", 34, 92, 224);
            Set("AccentHoverBrush", 25, 74, 184);
            Set("AccentSoftBrush", 230, 239, 255);
            Set("ScrollThumbBrush", 186, 198, 217);
            ThemeButton.Content = "☾";
        }
        UpdateFilterButtons();
        UpdateRailButtons();
        ApplySignInModeUi();
        RefreshCalendarUi();
    }

    internal void Restore()
    {
        Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
    }

    void UpdateSyncPeriodLabel()
    {
        if (SyncPeriodHint != null)
            SyncPeriodHint.Text = Ui.T("syncPeriod", preferences.SyncPeriodLabel);
    }

    void Feedback(string message, bool warning = false, bool toast = false)
    {
        Status.Text = message;
        Light.Fill = warning ? Brushes.DarkOrange : Brushes.MediumSeaGreen;
        if (SignIn.IsVisible) LoginError.Text = message;
        if (ToastBanner != null && ToastText != null && Workspace.IsVisible && (warning || toast) && !string.IsNullOrWhiteSpace(message)) {
            int rev = ++toastRevision;
            ToastText.Text = message;
            ToastBanner.BorderBrush = warning ? Brushes.DarkOrange : (Brush)(Resources["AccentBrush"] ?? Brushes.DodgerBlue);
            ToastBanner.Visibility = Visibility.Visible;
            if (!testing) {
                _ = Task.Delay(2800).ContinueWith(_ => Dispatcher.InvokeAsync(() => {
                    if (toastRevision == rev) ToastBanner.Visibility = Visibility.Collapsed;
                }));
            }
        }
    }

    async Task Run(Func<Task> work)
    {
        try { await work(); }
        catch (MailError err) {
            if (err.Expired) {
                await Reset(false);
                if (api.HasDirectAccounts) await Run(() => Sync(false));
            }
            Feedback(err.Message, true);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException) {
            if (api.HasAnyAccount) {
                var savedBoxes = api.Inbox.SavedAccounts;
                var preferred = account ?? api.Inbox.Selected ?? savedBoxes.FirstOrDefault();
                if (preferred != null && api.Cached(preferred, mailbox) is JsonNode cache) {
                    ShowWorkspace();
                    offline = true;
                    account = preferred;
                    if (savedBoxes.Count > 0 && !savedBoxes.SequenceEqual(Accounts.Items.Cast<Account>())) Accounts.ItemsSource = savedBoxes;
                    Accounts.SelectedItem = preferred;
                    RemoveMailboxBtn.Visibility = preferred.IsDirect ? Visibility.Visible : Visibility.Collapsed;
                    if (api.Inbox.CachedFolders(preferred) is JsonNode fTree) {
                        var fList = fTree.Items("folders").Select(Folder.Read).ToList();
                        if (fList.Count > 0) Folders.ItemsSource = fList;
                    }
                    Heading.Text = Ui.T("offlineMailbox", mailbox);
                    Display(cache["list"]!, false);
                    Empty(Ui.T("syncedMailAndContactsAreAvailable"));
                    NewMail.IsEnabled = false;
                }
                RefreshContactsUi();
                RefreshPmUiFromCache();
            }
            Feedback(Ui.T("offlineUsingEncryptedLocalData"), true);
        }
        catch (OperationCanceledException) { }
        catch (Exception) { Feedback(Ui.T("actionFailedTryAgain"), true); }
    }

    void ApplySignInModeUi()
    {
        if (BebestPanel == null) return;
        SenderPanel.Visibility = Visibility.Collapsed;
        LoginModes.Visibility = Visibility.Visible;
        SenderSave.IsDefault = false;
        pendingSender = null;
        ManualDisplayName.Clear(); ManualSignature.Clear();
        CustomServers.IsChecked = false;
        ManualUsername.Clear();
        BebestPanel.Visibility = manualModeActive ? Visibility.Collapsed : Visibility.Visible;
        ManualPanel.Visibility = manualModeActive ? Visibility.Visible : Visibility.Collapsed;
        void StyleSeg(Button b, bool active) {
            b.FontWeight = active ? FontWeights.SemiBold : FontWeights.Normal;
            b.Opacity = active ? 1.0 : 0.75;
            b.Background = active ? (Brush)(Resources["CardBg"] ?? Brushes.White) : Brushes.Transparent;
            b.Foreground = active ? (Brush)(Resources["TextBrush"] ?? Brushes.Black) : (Brush)(Resources["SubTextBrush"] ?? Brushes.Gray);
        }
        StyleSeg(ModeBebestBtn, !manualModeActive);
        StyleSeg(ModeManualBtn, manualModeActive);
        Enter.IsDefault = !manualModeActive;
        ManualConnectBtn.IsDefault = manualModeActive;
        BackToWorkspaceBtn.Visibility = api.HasAnyAccount ? Visibility.Visible : Visibility.Collapsed;
    }

    void SelectBebestModeClick(object sender, RoutedEventArgs e)
    {
        manualModeActive = false; LoginError.Text = "";
        ApplySignInModeUi();
        Email.Focus();
    }

    void SelectManualModeClick(object sender, RoutedEventArgs e)
    {
        manualModeActive = true; LoginError.Text = "";
        ApplySignInModeUi();
        ManualEmail.Focus();
    }

    void ManualEmailChanged(object sender, TextChangedEventArgs e)
    {
        var guessed = MailAutoDiscover.Guess(ManualEmail.Text.Trim());
        if (CustomServers.IsChecked != true) {
            ManualImapHost.Text = guessed.ImapHost;
            ManualImapPort.Text = guessed.ImapPort.ToString();
            SelectSecItem(ManualImapSec, guessed.ImapSecurity);
            ManualSmtpHost.Text = guessed.SmtpHost;
            ManualSmtpPort.Text = guessed.SmtpPort.ToString();
            SelectSecItem(ManualSmtpSec, guessed.SmtpSecurity);
        }
    }

    static void SelectSecItem(ComboBox box, string sec)
    {
        box.SelectedItem = box.Items.OfType<ComboBoxItem>().FirstOrDefault(i =>
            string.Equals(i.Tag as string, sec, StringComparison.OrdinalIgnoreCase)) ?? box.Items[0];
    }

    void ManualAutoChanged(object sender, RoutedEventArgs e)
    {
        if (ManualImapHost == null) return;
        ManualServerFields.Visibility = CustomServers.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        if (CustomServers.IsChecked != true) ManualEmailChanged(sender, new TextChangedEventArgs(TextBox.TextChangedEvent, UndoAction.None));
    }

    void BackLogin(object sender, RoutedEventArgs e)
    {
        api.CancelChallenge(); Code.Clear(); Password.Clear();
        SecondFactor.Visibility = Visibility.Collapsed;
        Credentials.Visibility = Visibility.Visible;
        Enter.Content = Ui.T("signIn"); LoginError.Text = "";
    }

    async void BrowserLoginClick(object sender, RoutedEventArgs e)
    {
        if (!BrowserLoginBtn.IsEnabled) return;
        browserAuthCts?.Cancel();
        browserAuthCts = new CancellationTokenSource();
        BrowserLoginBtn.IsEnabled = Enter.IsEnabled = false;
        BrowserWaitPanel.Visibility = Visibility.Visible;
        LoginError.Text = "";
        try {
            await LoginInsidePm(browserAuthCts.Token);
            if (!preferences.SetupCompleted && !testing) {
                await ShowNotificationsSetup();
            } else {
                await Sync(false);
            }
        } catch (OperationCanceledException) {
            LoginError.Text = "";
        } catch (MailError err) {
            Feedback(err.Message, true);
        } catch (Exception) {
            Feedback(Ui.T("couldNotSignInViaBebest"), true);
        } finally {
            BrowserWaitPanel.Visibility = Visibility.Collapsed;
            BrowserLoginBtn.IsEnabled = Enter.IsEnabled = true;
        }
    }

    void CancelBrowserLoginClick(object sender, RoutedEventArgs e) => browserAuthCts?.Cancel();

    async void LoginClick(object sender, RoutedEventArgs e)
    {
        if (!Enter.IsEnabled) return;
        Enter.IsEnabled = BrowserLoginBtn.IsEnabled = false;
        await Run(async () => {
            if (!api.NeedsCode && (Email.Text.Trim() == "" || Password.Password.Length == 0)) {
                Feedback(Ui.T("enterYourEmailAndPassword")); return;
            }
            LoginError.Text = Ui.T("connecting");
            bool ok = await api.Login(Email.Text.Trim(), Password.Password, Code.Text.Trim(), Remember.IsChecked == true);
            Password.Clear(); Code.Clear();
            if (!ok) {
                Credentials.Visibility = Visibility.Collapsed;
                SecondFactor.Visibility = Visibility.Visible;
                Enter.Content = Ui.T("confirm"); LoginError.Text = ""; Code.Focus(); return;
            }
            BackLogin(sender, e);
            if (!preferences.SetupCompleted && !testing) await ShowNotificationsSetup();
            else await Sync(false);
        });
        Enter.IsEnabled = BrowserLoginBtn.IsEnabled = true;
    }

    async void ManualConnectClick(object sender, RoutedEventArgs e)
    {
        if (!ManualConnectBtn.IsEnabled) return;
        string email = ManualEmail.Text.Trim().ToLowerInvariant();
        string pass = ManualPassword.Password;
        if (!email.Contains('@') || pass.Length == 0) {
            LoginError.Text = Ui.T("enterAValidEmailAndPassword");
            return;
        }
        if (CustomServers.IsChecked == true &&
            (string.IsNullOrWhiteSpace(ManualImapHost.Text) || string.IsNullOrWhiteSpace(ManualSmtpHost.Text) ||
             !ushort.TryParse(ManualImapPort.Text, out var inputPort) || inputPort == 0 ||
             !ushort.TryParse(ManualSmtpPort.Text, out var outputPort) || outputPort == 0)) {
            LoginError.Text = Ui.T("checkTheServerAddressesAndPorts"); return;
        }
        ManualConnectBtn.IsEnabled = false;
        LoginModes.IsEnabled = ManualPanel.IsEnabled = BackToWorkspaceBtn.IsEnabled = false;
        LoginError.Text = Ui.T("checkingConnection");
        try {
            var discovered = CustomServers.IsChecked != true
                ? await MailAutoDiscover.DiscoverAsync(email, allowProbe: !testing)
                : new DiscoveredMailSettings(
                    email,
                    ManualImapHost.Text.Trim(),
                    int.TryParse(ManualImapPort.Text.Trim(), out int ip) ? ip : 993,
                    (ManualImapSec.SelectedItem as ComboBoxItem)?.Tag as string ?? "tls",
                    ManualSmtpHost.Text.Trim(),
                    int.TryParse(ManualSmtpPort.Text.Trim(), out int sp) ? sp : 465,
                    (ManualSmtpSec.SelectedItem as ComboBoxItem)?.Tag as string ?? "tls",
                    false
                );

            var cfg = new DirectAccountConfig(
                "",
                email,
                "",
                CustomServers.IsChecked == true ? ManualUsername.Text.Trim() : "",
                pass,
                discovered.ImapHost,
                discovered.ImapPort,
                discovered.ImapSecurity,
                discovered.SmtpHost,
                discovered.SmtpPort,
                discovered.SmtpSecurity
            );
            var verified = await api.VerifyDirectAccountAsync(cfg);
            ManualPassword.Clear();
            OpenSenderStep(verified);
        } catch (MailError err) {
            LoginError.Text = err.Message;
        } catch (Exception) {
            LoginError.Text = Ui.T("couldNotConnectCheckYourEmail");
        } finally {
            LoginModes.IsEnabled = ManualPanel.IsEnabled = BackToWorkspaceBtn.IsEnabled = ManualConnectBtn.IsEnabled = true;
        }
    }

    internal void OpenSenderStep(DirectAccountConfig cfg)
    {
        pendingSender = cfg;
        LoginError.Text = "";
        LoginModes.Visibility = ManualPanel.Visibility = BebestPanel.Visibility = BackToWorkspaceBtn.Visibility = Visibility.Collapsed;
        ManualConnectBtn.IsDefault = Enter.IsDefault = false;
        SenderPanel.Visibility = Visibility.Visible;
        SenderAddress.Text = cfg.Email;
        ManualDisplayName.Text = cfg.DisplayName;
        ManualSignature.Text = cfg.Signature ?? "";
        autoSignature = string.IsNullOrWhiteSpace(cfg.DisplayName);
        SenderSave.IsDefault = true;
        ManualDisplayName.Focus();
    }

    void SenderNameChanged(object sender, TextChangedEventArgs e)
    {
        if (!autoSignature || ManualSignature == null) return;
        settingSignature = true;
        var name = ManualDisplayName.Text.Trim();
        ManualSignature.Text = name == "" ? "" : Ui.T("closing") + name;
        settingSignature = false;
    }

    void SenderSignatureChanged(object sender, TextChangedEventArgs e)
    {
        if (!settingSignature) autoSignature = false;
    }

    void CancelSenderClick(object sender, RoutedEventArgs e)
    {
        ApplySignInModeUi(); LoginError.Text = ""; ManualPassword.Focus();
    }

    internal Account SaveSenderStep()
    {
        var cfg = pendingSender ?? throw new MailError(Ui.T("checkYourMailbox"));
        var result = api.SaveSender(cfg with { DisplayName = ManualDisplayName.Text.Trim(), Signature = ManualSignature.Text.Trim() },
            ManualRemember.IsChecked == true);
        pendingSender = null;
        SenderSave.IsDefault = false;
        ManualEmail.Clear(); ManualUsername.Clear();
        return result;
    }

    async void SaveSenderClick(object sender, RoutedEventArgs e)
    {
        try {
            account = SaveSenderStep();
            LoginError.Text = "";
            if (!preferences.SetupCompleted) await ShowNotificationsSetup();
            else await Run(() => Sync(false));
        } catch (MailError err) { LoginError.Text = err.Message; }
        catch { LoginError.Text = Ui.T("couldNotSaveMailboxDetails"); }
    }

    internal async Task ShowNotificationsSetup()
    {
        SignIn.Visibility = Visibility.Collapsed;
        Workspace.Visibility = Visibility.Collapsed;
        NotificationsSetup.Visibility = Visibility.Visible;
        Enter.IsDefault = ManualConnectBtn.IsDefault = false;
        FinishSetupBtn.IsDefault = true;

        RadioPush.IsChecked = preferences.SyncMode == "push";
        RadioFetch.IsChecked = preferences.SyncMode == "fetch";
        RadioManual.IsChecked = preferences.SyncMode == "manual";
        UpdateSyncModeUi();

        ConnectedAccountsChips.Children.Clear();
        var chips = new List<string>();
        if (api.HasSession) {
            try {
                var st = await api.Mail("status");
                foreach (var a in st.Items("accounts").Where(x => x.Yes("configured"))) {
                    var em = a.Str("email");
                    if (em != "") chips.Add("bebest.am · " + em);
                }
            } catch { chips.Add("bebest.am"); }
        }
        foreach (var d in api.DirectAccounts) chips.Add(d.Email);
        foreach (var chipText in chips.Distinct()) {
            var b = new Border {
                Background = (Brush)Resources["InputBg"],
                BorderBrush = (Brush)Resources["LineBrush"],
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(12),
                Padding = new Thickness(10, 4, 10, 4),
                Margin = new Thickness(0, 0, 6, 6),
                Child = new TextBlock { Text = "✓ " + chipText, FontSize = 12, Foreground = (Brush)Resources["TextBrush"] },
            };
            ConnectedAccountsChips.Children.Add(b);
        }
    }

    void UpdateSyncModeUi()
    {
        if (RadioPush == null || SyncModeHint == null) return;
        string mode = RadioManual.IsChecked == true ? "manual" : (RadioFetch.IsChecked == true ? "fetch" : "push");
        preferences.SyncMode = mode;
        SyncModeHint.Text = mode switch {
            "manual" => Ui.T("mailSyncsOnlyWhenYouRefresh"),
            "fetch" => Ui.T("checksForNewMailEveryMinute"),
            _ => Ui.T("check15Hint"),
        };
        if (Resources.Contains("LineBrush")) {
            var activeBrush = new SolidColorBrush(Color.FromRgb(34, 92, 224));
            var normalBrush = (Brush)Resources["LineBrush"];
            CardPush.BorderBrush = mode == "push" ? activeBrush : normalBrush;
            CardFetch.BorderBrush = mode == "fetch" ? activeBrush : normalBrush;
            CardManual.BorderBrush = mode == "manual" ? activeBrush : normalBrush;
        }
    }

    void SelectSyncPush(object sender, MouseButtonEventArgs e) => RadioPush.IsChecked = true;
    void SelectSyncFetch(object sender, MouseButtonEventArgs e) => RadioFetch.IsChecked = true;
    void SelectSyncManual(object sender, MouseButtonEventArgs e) => RadioManual.IsChecked = true;
    void SyncRadioChecked(object sender, RoutedEventArgs e) => UpdateSyncModeUi();

    void NotifBackClick(object sender, RoutedEventArgs e) => AddAnotherAccountClick(sender, e);

    void AddAnotherAccountClick(object sender, RoutedEventArgs e)
    {
        NotificationsSetup.Visibility = Visibility.Collapsed;
        FinishSetupBtn.IsDefault = false;
        Workspace.Visibility = Visibility.Collapsed;
        SignIn.Visibility = Visibility.Visible;
        LoginError.Text = "";
        ApplySignInModeUi();
    }

    async void FinishSetupClick(object sender, RoutedEventArgs e)
    {
        UpdateSyncModeUi();
        preferences.SetupCompleted = true;
        preferences.Notify = preferences.SyncMode != "manual";
        if (!testing) preferences.SaveQuietly();
        timer.Interval = preferences.SyncInterval;
        NotificationsSetup.Visibility = Visibility.Collapsed;
        FinishSetupBtn.IsDefault = false;
        await Run(() => Sync(false));
    }

    void AddMailboxClick(object sender, RoutedEventArgs e)
    {
        Workspace.Visibility = Visibility.Collapsed;
        NotificationsSetup.Visibility = Visibility.Collapsed;
        SignIn.Visibility = Visibility.Visible;
        LoginError.Text = "";
        ApplySignInModeUi();
    }

    async void BackToWorkspaceClick(object sender, RoutedEventArgs e)
    {
        if (!api.HasAnyAccount) return;
        ShowWorkspace();
        await Run(() => Sync(true));
    }

    async void RemoveMailboxClick(object sender, RoutedEventArgs e)
    {
        if (account is not { IsDirect: true } box) return;
        if (!testing && MessageBox.Show(this, Ui.T("remove0FromThisApp", box.Email), "Mail Bebest", MessageBoxButton.YesNo) != MessageBoxResult.Yes)
            return;
        api.RemoveDirectAccount(box.Id);
        account = null;
        if (!api.HasAnyAccount) {
            await Reset(false);
        } else {
            await Run(() => Sync(false));
        }
    }

    void ShowWorkspace()
    {
        SignIn.Visibility = Visibility.Collapsed;
        NotificationsSetup.Visibility = Visibility.Collapsed;
        Workspace.Visibility = Visibility.Visible;
        Enter.IsDefault = ManualConnectBtn.IsDefault = FinishSetupBtn.IsDefault = false;
        SwitchModule(activeModule);
    }

    async Task Reset(bool notify)
    {
        browserAuthCts?.Cancel();
        ++revision; ++readId;
        busy = false; account = null; offline = false; latestSignature = null;
        allRows = []; listFilter = "all"; UpdateFilterButtons();
        timer.Stop();
        Accounts.ItemsSource = Folders.ItemsSource = Letters.ItemsSource = null;
        RemoveMailboxBtn.Visibility = Visibility.Collapsed;
        Empty(""); Query.Clear(); ClearQuery.Visibility = Visibility.Collapsed;
        Count.Text = ""; search = ""; mailbox = "INBOX"; page = 1;
        SignIn.Visibility = Visibility.Visible; NotificationsSetup.Visibility = Visibility.Collapsed; Workspace.Visibility = Visibility.Collapsed;
        BackLogin(this, new());
        if (!notify && api.HasDirectAccounts) await api.DisconnectBebestSessionAsync(false);
        else await api.Logout(notify);
        ApplySignInModeUi();
        if (!testing) timer.Start();
    }

    void ChangeAppLanguage(object sender, SelectionChangedEventArgs e)
    {
        if (AppLanguage.SelectedValue is not string language || language == Ui.Language) return;
        Ui.Apply(language, Resources);
        preferences.AppLanguage = language;
        if (!testing) preferences.SaveQuietly();
        Enter.Content = Ui.T(api.NeedsCode ? "confirm" : "signIn");
        if (!busy) LoginError.Text = "";
        UpdateSyncPeriodLabel();
        UpdateSyncModeUi();
        SuiteUpdate.Content = UpdateButton.Content = offeredVersion.Length == 0
            ? Ui.T("checkForUpdates") : Ui.T("updateTo0", offeredVersion);
        if (tray?.ContextMenuStrip is { } menu) {
            menu.Items[0].Text = Ui.T("openMail");
            menu.Items[2].Text = Ui.T("lockPin");
            menu.Items[3].Text = Ui.T("exit");
        }
        if (autoSignature && SenderPanel.IsVisible) SenderNameChanged(this, null!);
        if (!Workspace.IsVisible) return;
        updatingList = true;
        try {
            Folders.Items.Refresh();
            Letters.Items.Refresh();
        } finally { updatingList = false; }
        if (Folders.SelectedItem is Folder folder) Heading.Text = folder.Label;
        if (allRows.Count == 0) Count.Text = Ui.T("noMessages");
        if (current != null && account != null && Letters.SelectedItem is Letter selected)
            RenderReader(current, account, selected, readId);
        else if (current == null && !busy)
            EmptyText.Text = Ui.T(account == null ? "noMailboxLinkedContactYourAdministrator" :
                Letters.Items.Count > 0 ? "selectAMessage" : listFilter == "all" ? "noMessages" : "noMessagesMatchThisFilter");
        if (activeModule == "contacts") RefreshContactsUi();
        if (activeModule is "calendar" or "tasks" or "pm") RefreshPmUiFromCache();
    }

    void Empty(string text)
    {
        current = null;
        Reader.Visibility = Visibility.Collapsed;
        Placeholder.Visibility = Visibility.Visible;
        EmptyText.Text = text;
        Subject.Text = Author.Text = Body.Text = SentAt.Text = Initial.Text = Recipients.Text = "";
        Files.Children.Clear();
        Links.Children.Clear();
    }

    internal async Task Sync(bool quiet)
    {
        var ticket = ++revision;
        busy = true;
        try {
            var boxes = new List<Account>();
            string preferredBebestId = "";
            if (api.HasSession) {
                var status = await api.Mail("status");
                if (ticket != revision) return;
                latestSignature = status["signature"];
                if (status.Yes("enabled")) {
                    var ready = status.Items("accounts").FirstOrDefault(a => a.Yes("configured") && a.Str("status") is "connected" or "admin_preconfigured");
                    preferredBebestId = ready.Str("accountId");
                    foreach (var a in status.Items("accounts").Where(a => a.Yes("configured")))
                        boxes.Add(new Account(a.Str("accountId"), a.Str("email"), IsDirect: false));
                }
            }
            boxes.AddRange(api.GetDirectAccountModels());
            ShowWorkspace();
            offline = false;
            if (boxes.Count == 0) {
                ++readId; account = null; allRows = [];
                Accounts.ItemsSource = Folders.ItemsSource = Letters.ItemsSource = null;
                RemoveMailboxBtn.Visibility = Visibility.Collapsed;
                NewMail.IsEnabled = false; Count.Text = "";
                api.ForgetInbox();
                Empty(Ui.T("noMailboxLinkedContactYourAdministrator"));
                Feedback(Ui.T("waitingForMailboxConnection"), true);
                return;
            }
            api.RestrictMailboxes(boxes);
            var next = boxes.FirstOrDefault(a => a == account)
                ?? (preferredBebestId != "" ? boxes.FirstOrDefault(a => !a.IsDirect && a.Id == preferredBebestId) : null)
                ?? boxes[0];
            if (!boxes.SequenceEqual(Accounts.Items.Cast<Account>())) Accounts.ItemsSource = boxes;
            Accounts.SelectedItem = next;
            RemoveMailboxBtn.Visibility = next.IsDirect ? Visibility.Visible : Visibility.Collapsed;
            if (next != account) {
                ++readId; account = next; quiet = false; mailbox = "INBOX"; page = 1;
                Query.Clear(); ClearQuery.Visibility = Visibility.Collapsed; search = ""; listFilter = "all"; UpdateFilterButtons();
                allRows = []; Letters.ItemsSource = Folders.ItemsSource = null;
                api.SelectCachedAccount(next);
                Empty(Ui.T("connecting"));
            }
            NewMail.IsEnabled = !busy;
            var folderResult = await api.LoadFoldersAsync(next);
            if (ticket != revision) return;
            if (api.CanCache(next)) api.Inbox.SaveFolders(next, folderResult);
            var dirs = folderResult.Items("folders").Select(Folder.Read).ToList();
            if (dirs.Count == 0) throw new MailError(Ui.T("foldersUnavailable"));
            if (!dirs.SequenceEqual(Folders.Items.Cast<Folder>())) Folders.ItemsSource = dirs;
            var dir = dirs.FirstOrDefault(f => f.Path == mailbox) ?? dirs[0];
            Folders.SelectedItem = dir;
            if (dir.Path != mailbox) { mailbox = dir.Path; page = 1; quiet = false; }
            Heading.Text = dir.Label;
            await LoadPage(ticket, quiet);
            if (api.HasSession) {
                _ = SyncDirectoryContactsAsync(quiet);
                _ = SyncPmStateAsync();
            }
        } finally { if (ticket == revision) busy = false; }
    }

    async Task LoadPage(int ticket, bool quiet)
    {
        if (account == null) return;
        var box = account;
        if (!quiet) { ++readId; Empty(Ui.T("selectAMessage")); Letters.ItemsSource = null; Feedback(Ui.T("refreshing")); }
        int pageSize = testing ? 30 : preferences.SyncPageSize;
        var result = await api.LoadMessagesAsync(box, mailbox, page, pageSize, search);
        if (ticket != revision) return;
        bool isPrimaryPage = page == 1 && search == "";
        if (isPrimaryPage) {
            if (mailbox.Equals("INBOX", StringComparison.OrdinalIgnoreCase) && quiet && preferences.Notify && allRows.Count > 0 &&
                result.Items("messages").Any(n => !n.Yes("seen") && long.TryParse(n.Str("uid"), out long id) && id > long.Parse(allRows[0].Id))) {
                tray?.ShowBalloonTip(3500, "Mail Bebest", Ui.T("youHaveNewMail"), Forms.ToolTipIcon.Info);
            }
            api.Cache(box, result, mailbox);
            _ = SyncRecentBodiesAsync(box, mailbox, result, ticket);
        }
        Display(result, quiet);
        Feedback(Ui.T("updatedAt", box.Email, DateTime.Now));
    }

    async Task SyncRecentBodiesAsync(Account box, string folder, JsonNode listResult, int ticket)
    {
        if (testing || preCaching || offline || !api.HasAnyAccount) return;
        preCaching = true;
        try {
            int maxSync = preferences.SyncPeriod == "all" ? 40 : 20;
            int synced = 0;
            foreach (var item in listResult.Items("messages").OfType<JsonNode>()) {
                if (ticket != revision || box != account || offline || synced >= maxSync) break;
                if (api.HasCachedBody(box, item)) continue;
                var uid = item.Str("uid");
                if (uid == "") continue;
                try {
                    var mail = await api.LoadMessageDetailAsync(box, folder, uid, markSeen: false);
                    if (ticket == revision && box == account) api.CacheBody(box, item, mail);
                    synced++;
                } catch { break; }
            }
        } finally { preCaching = false; }
    }

    void UpdateFilterButtons()
    {
        void StylePill(Button? btn, bool active) {
            if (btn == null) return;
            btn.FontWeight = active ? FontWeights.SemiBold : FontWeights.Normal;
            btn.Opacity = 1.0;
            btn.Background = active ? (Brush)(Resources["AccentBrush"] ?? Brushes.DodgerBlue) : (Brush)(Resources["InputBg"] ?? Brushes.LightGray);
            btn.Foreground = active ? Brushes.White : (Brush)(Resources["SubTextBrush"] ?? Brushes.Black);
            btn.BorderThickness = new Thickness(active ? 0 : 1);
            btn.BorderBrush = active ? Brushes.Transparent : (Brush)(Resources["LineBrush"] ?? Brushes.LightGray);
        }
        StylePill(FilterAll, listFilter == "all");
        StylePill(FilterPeople, listFilter == "people");
        StylePill(FilterServices, listFilter == "services");
        StylePill(FilterUnread, listFilter == "unread");
        StylePill(FilterStarred, listFilter == "starred");
    }

    void ApplyFilter(bool quiet = false)
    {
        var visible = listFilter switch {
            "unread" => allRows.Where(x => !x.Row.Yes("seen")).ToList(),
            "starred" => allRows.Where(x => x.Row.Yes("flagged")).ToList(),
            "people" => allRows.Where(x => !BlueMailData.IsServiceAddress(x.Row)).ToList(),
            "services" => allRows.Where(x => BlueMailData.IsServiceAddress(x.Row)).ToList(),
            _ => allRows,
        };
        var old = Letters.SelectedItem as Letter;
        if (quiet && visible.Select(x => x.Row.ToJsonString()).SequenceEqual(Letters.Items.Cast<Letter>().Select(x => x.Row.ToJsonString()))) return;
        updatingList = true;
        Letters.ItemsSource = visible;
        if (old != null) Letters.SelectedItem = visible.Find(x => x.Id == old.Id);
        updatingList = false;
        if (quiet && old != null && Letters.SelectedItem == null) { ++readId; Empty(Ui.T("selectAMessage")); }
        if (visible.Count == 0 && current == null) Empty(listFilter == "all" ? Ui.T("noMessages") : Ui.T("noMessagesMatchThisFilter"));
    }

    void Display(JsonNode result, bool quiet)
    {
        bool outgoing = mailbox.Equals("Sent", StringComparison.OrdinalIgnoreCase);
        allRows = result.Items("messages").OfType<JsonNode>().Select(n => new Letter(n, outgoing)).ToList();
        int step = testing ? 30 : preferences.SyncPageSize;
        var total = result["total"]?.GetValue<int>() ?? allRows.Count;
        Count.Text = allRows.Count == 0 ? Ui.T("noMessages") : $"{(page-1)*step+1}–{(page-1)*step+allRows.Count} / {total}";
        NextPage.IsEnabled = !offline && page * step < total; PrevPage.IsEnabled = !offline && page > 1;
        ApplyFilter(quiet);
    }

    async void AccountChanged(object sender, SelectionChangedEventArgs e)
    {
        if (Accounts.SelectedItem is not Account next || next == account || busy) return;
        if (offline) {
            if (api.Cached(next, mailbox) is JsonNode snap) {
                account = next;
                api.SelectCachedAccount(next);
                Display(snap["list"]!, false);
                Empty(Ui.T("syncedMessagesAreAvailableOffline"));
            }
            return;
        }
        account = next; mailbox = "INBOX"; page = 1;
        Query.Clear(); ClearQuery.Visibility = Visibility.Collapsed; search = ""; listFilter = "all"; UpdateFilterButtons();
        ++readId; allRows = []; Letters.ItemsSource = Folders.ItemsSource = null; Empty(Ui.T("connecting"));
        await Run(async () => { api.SelectCachedAccount(next); await Sync(false); });
    }
    async void FolderChanged(object sender, SelectionChangedEventArgs e)
    {
        if (busy || Folders.SelectedItem is not Folder f || account == null) return;
        mailbox = f.Path; Heading.Text = f.Label; page = 1;
        Query.Clear(); ClearQuery.Visibility = Visibility.Collapsed; search = ""; listFilter = "all"; UpdateFilterButtons();
        if (offline) {
            if (api.Cached(account, mailbox) is JsonNode snap) {
                Display(snap["list"]!, false);
                Empty(Ui.T("savedMessagesInThisFolderAre"));
            } else {
                allRows = []; Letters.ItemsSource = null;
                Empty(Ui.T("thisFolderHasNotBeenSynced"));
            }
            return;
        }
        await Browse();
    }
    async Task Browse()
    {
        if (busy || account == null || offline) return;
        int id = ++revision;
        busy = true;
        try { await Run(() => LoadPage(id, false)); } finally { if (id == revision) busy = false; }
    }
    async void RefreshClick(object? sender, RoutedEventArgs e) { if (!busy) await Run(() => Sync(true)); }
    async void FindClick(object sender, RoutedEventArgs e)
    {
        if (busy || offline) return;
        page = 1; search = Query.Text.Trim();
        ClearQuery.Visibility = search.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        await Browse();
    }
    async void ClearQueryClick(object sender, RoutedEventArgs e)
    {
        Query.Clear(); ClearQuery.Visibility = Visibility.Collapsed;
        if (search == "" || busy || offline) return;
        search = ""; page = 1;
        await Browse();
    }
    void FilterAllClick(object sender, RoutedEventArgs e) { listFilter = "all"; UpdateFilterButtons(); ApplyFilter(); }
    void FilterPeopleClick(object sender, RoutedEventArgs e) { listFilter = "people"; UpdateFilterButtons(); ApplyFilter(); }
    void FilterServicesClick(object sender, RoutedEventArgs e) { listFilter = "services"; UpdateFilterButtons(); ApplyFilter(); }
    internal void FilterServicesBtnClickProxy() => FilterServicesClick(this, new RoutedEventArgs());
    void FilterUnreadClick(object sender, RoutedEventArgs e) { listFilter = "unread"; UpdateFilterButtons(); ApplyFilter(); }
    void FilterStarClick(object sender, RoutedEventArgs e) { listFilter = "starred"; UpdateFilterButtons(); ApplyFilter(); }
    void QueryKey(object sender, KeyEventArgs e) { if (e.Key == Key.Enter) FindClick(sender, e); }
    async void NextClick(object sender, RoutedEventArgs e) { if (!busy && !offline) { page++; await Browse(); } }
    async void PrevClick(object sender, RoutedEventArgs e) { if (!busy && !offline && page > 1) { page--; await Browse(); } }

    internal async Task Open(Letter item)
    {
        if (account == null) return;
        int id = ++readId;
        var box = account;
        JsonNode? mail = null;
        if (offline) {
            mail = api.CachedBody(box, item.Row);
            if (mail == null) {
                Empty(Ui.T("thisMessageIsNotSavedOffline"));
                return;
            }
        } else {
            Empty(Ui.T("loading"));
            mail = await api.LoadMessageDetailAsync(box, mailbox, item.Id, markSeen: true);
            if (id != readId) return;
            if (page == 1 && search == "") {
                api.CacheBody(box, item.Row, mail);
            }
        }
        current = mail;
        if (!offline) {
            item.Row["seen"] = true;
            Letters.Items.Refresh();
        }
        if (!offline) mail["seen"] = true;
        RenderReader(mail, box, item, id);
        Scroller.ScrollToHome();
    }

    void RenderReader(JsonNode mail, Account box, Letter item, int id)
    {
        Placeholder.Visibility = Visibility.Collapsed;
        Reader.Visibility = Visibility.Visible;
        Subject.Text = mail.Str("subject") is { Length: > 0 } subj ? subj : Ui.T("noSubject");
        var from = mail.Items("from").FirstOrDefault();
        var name = Letter.Name(from);
        Author.Text = name == from.Str("address") ? name : $"{name}  <{from.Str("address")}>";
        Initial.Text = name.Length > 0 ? System.Globalization.StringInfo.GetNextTextElement(name).ToUpperInvariant() : "@";
        SentAt.Text = (DateTimeOffset.TryParse(mail.Str("dateIso"), out var date) ? date.LocalDateTime.ToString("dd.MM.yyyy  HH:mm") : "")
            + (offline ? Ui.T("offlineSuffix") : "");
        var toStr = string.Join(", ", mail.Items("to").Select(x => x.Str("address")).Where(x => x.Length > 0));
        var ccStr = string.Join(", ", mail.Items("cc").Select(x => x.Str("address")).Where(x => x.Length > 0));
        Recipients.Text = (toStr.Length > 0 ? Ui.T("toLine", toStr) : "") + (ccStr.Length > 0 ? Ui.T("ccLine", ccStr) : "");

        bool isSeen = mail.Yes("seen");
        bool isFlagged = mail.Yes("flagged");
        Star.Content = isFlagged ? Ui.T("starred") : Ui.T("importantIcon");
        SeenBtn.Content = isSeen ? Ui.T("markUnread") : Ui.T("markRead");
        foreach (var btn in new[] { ReplyBtn, ReplyAllBtn, ForwardBtn, SeenBtn, Star, ArchiveBtn, SpamBtn, MoveBtn, DeleteBtn })
            btn.IsEnabled = !offline;
        CreateTaskFromMailBtn.IsEnabled = !offline && api.HasSession;

        string textBody = mail.Str("text");
        Body.Text = textBody;

        var folder = mailbox;
        var atts = mail.Items("attachments").Where(a => !a.Yes("inline")).ToList();
        Files.Children.Clear();
        if (atts.Count > 1 && !offline) {
            var saveAll = new Button {
                Content = Ui.T("saveAll") + atts.Count + ")",
                BorderThickness = new Thickness(1),
                Margin = new Thickness(0, 0, 6, 6), Padding = new Thickness(12, 6, 12, 6), FontWeight = FontWeights.SemiBold
            };
            saveAll.SetResourceReference(Control.BackgroundProperty, "AccentSoftBrush");
            saveAll.SetResourceReference(Control.ForegroundProperty, "AccentBrush");
            saveAll.SetResourceReference(Control.BorderBrushProperty, "LineBrush");
            saveAll.Click += async (_, _) => await Run(async () => {
                var dlg = new Microsoft.Win32.OpenFolderDialog { Title = Ui.T("selectAFolderForAllAttachments") };
                if (dlg.ShowDialog(this) != true) return;
                foreach (var a in atts) {
                    var fname = Path.GetFileName(a.Str("filename"));
                    if (string.IsNullOrWhiteSpace(fname)) continue;
                    var bytes = await api.DownloadAttachmentForAccountAsync(box, folder, item.Id, a.Str("index"));
                    await File.WriteAllBytesAsync(Path.Combine(dlg.FolderName, fname), bytes);
                }
                Feedback(Ui.T("attachmentsSaved0", atts.Count), toast: true);
            });
            Files.Children.Add(saveAll);
        }
        foreach (var attachment in atts) {
            if (attachment == null) continue;
            var filename = Path.GetFileName(attachment.Str("filename"));
            var sizeB = attachment["sizeBytes"]?.GetValue<long>() ?? 0;
            var label = sizeB > 0 ? Ui.T("attachmentSize", filename, sizeB / 1024.0) : $"↓  {filename}";
            var attIdx = attachment.Str("index");
            bool attCached = api.Inbox.ReadAttachment(box, folder, item.Id, attIdx) != null;
            var button = new Button {
                Content = label,
                BorderThickness = new Thickness(1),
                Margin = new Thickness(0, 0, 6, 6), Padding = new Thickness(10, 5, 10, 5), IsEnabled = !offline || attCached
            };
            button.SetResourceReference(Control.BackgroundProperty, "InputBg");
            button.SetResourceReference(Control.ForegroundProperty, "TextBrush");
            button.SetResourceReference(Control.BorderBrushProperty, "LineBrush");
            button.Click += async (_, _) => await Run(async () => {
                var dialog = new Microsoft.Win32.SaveFileDialog { FileName = filename };
                if (dialog.ShowDialog(this) != true) return;
                var bytes = await api.DownloadAttachmentForAccountAsync(box, folder, item.Id, attIdx);
                if (readId == id) await File.WriteAllBytesAsync(dialog.FileName, bytes);
            });
            Files.Children.Add(button);
        }

        Links.Children.Clear();
        foreach (var url in SafeLinkRe.Matches(textBody).Select(m => m.Value.TrimEnd('.', ',', ';', ')', ']')).Distinct().Take(5)) {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || !uri.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase)) continue;
            var linkBtn = new Button {
                Content = "🔗 " + uri.Host + (uri.AbsolutePath.Length > 1 ? "/…" : ""),
                ToolTip = uri.AbsoluteUri,
                BorderThickness = new Thickness(1),
                Margin = new Thickness(0, 0, 6, 4), Padding = new Thickness(10, 4, 10, 4), FontSize = 12
            };
            linkBtn.SetResourceReference(Control.BackgroundProperty, "InputBg");
            linkBtn.SetResourceReference(Control.ForegroundProperty, "AccentBrush");
            linkBtn.SetResourceReference(Control.BorderBrushProperty, "LineBrush");
            linkBtn.Click += (_, _) => {
                try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                catch { Feedback(Ui.T("couldNotOpenTheLink"), true); }
            };
            Links.Children.Add(linkBtn);
        }

        Feedback(offline ? Ui.T("offlineAccount", box.Email) : box.Email);
    }

    void CopySenderEmailClick(object sender, RoutedEventArgs e)
    {
        var addr = current?.Items("from").FirstOrDefault().Str("address");
        if (string.IsNullOrWhiteSpace(addr)) return;
        try { Clipboard.SetText(addr); Feedback(Ui.T("copiedAddress", addr), toast: true); }
        catch { Feedback(addr, toast: true); }
    }

    async void LetterChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!updatingList && Letters.SelectedItem is Letter item) await Run(() => Open(item));
    }

    internal async void FlagClick(object sender, RoutedEventArgs e)
    {
        if (current == null || account == null || offline) return;
        var msg = current; bool flag = !msg.Yes("flagged");
        await Run(async () => {
            await api.SetFlagsForAccountAsync(account, mailbox, msg.Str("uid"), null, flag);
            if (msg != current) return;
            msg["flagged"] = flag;
            Star.Content = flag ? Ui.T("starred") : Ui.T("importantIcon");
            if (Letters.SelectedItem is Letter row) row.Row["flagged"] = flag;
            Letters.Items.Refresh();
        });
    }

    internal async void SeenClick(object sender, RoutedEventArgs e)
    {
        if (current == null || account == null || offline) return;
        var msg = current; bool nextSeen = !msg.Yes("seen");
        await Run(async () => {
            await api.SetFlagsForAccountAsync(account, mailbox, msg.Str("uid"), nextSeen, null);
            if (msg != current) return;
            msg["seen"] = nextSeen;
            SeenBtn.Content = nextSeen ? Ui.T("markUnread") : Ui.T("markRead");
            if (Letters.SelectedItem is Letter row) row.Row["seen"] = nextSeen;
            Letters.Items.Refresh();
        });
    }

    internal async Task MoveCurrentToRole(string role, bool permIfMissing = false)
    {
        if (current == null || account == null || offline) return;
        var dirs = Folders.Items.Cast<Folder>().ToList();
        var curFolder = dirs.FirstOrDefault(f => f.Path == mailbox);
        var target = dirs.FirstOrDefault(f => f.Role.Equals(role, StringComparison.OrdinalIgnoreCase));
        if (role == "trash" && (curFolder?.Role == "trash" || target == null)) {
            if (!testing && MessageBox.Show(this, Ui.T("deleteThisMessagePermanently"), "Mail Bebest", MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
            await api.MoveOrDeleteForAccountAsync(account, mailbox, current.Str("uid"), "", true);
        } else {
            if (target == null) { Feedback(Ui.T("noMatchingFolderFound"), true); return; }
            if (target.Path == mailbox && !permIfMissing) return;
            await api.MoveOrDeleteForAccountAsync(account, mailbox, current.Str("uid"), target.Path, false);
        }
        Empty(Ui.T("messageMoved"));
        await Sync(true);
    }

    async void ArchiveClick(object sender, RoutedEventArgs e) => await Run(() => MoveCurrentToRole("archive"));
    async void SpamClick(object sender, RoutedEventArgs e) => await Run(() => MoveCurrentToRole("junk"));
    internal async void DeleteClick(object sender, RoutedEventArgs e) => await Run(() => MoveCurrentToRole("trash", true));

    void MoveMenuClick(object sender, RoutedEventArgs e)
    {
        if (current == null || account == null || offline) return;
        var menu = new ContextMenu();
        foreach (var f in Folders.Items.Cast<Folder>().Where(x => x.Path != mailbox)) {
            var dest = f;
            var item = new MenuItem { Header = dest.Label };
            item.Click += async (_, _) => await Run(async () => {
                if (current == null || account == null) return;
                await api.MoveOrDeleteForAccountAsync(account, mailbox, current.Str("uid"), dest.Path, false);
                Empty(Ui.T("messageMovedTo0", dest.Label));
                await Sync(true);
            });
            menu.Items.Add(item);
        }
        if (menu.Items.Count == 0) return;
        menu.PlacementTarget = MoveBtn;
        menu.IsOpen = true;
    }

    void ComposeClick(object sender, RoutedEventArgs e) => Compose(ComposeMode.New);
    void ReplyClick(object sender, RoutedEventArgs e) => Compose(ComposeMode.Reply);
    void ReplyAllClick(object sender, RoutedEventArgs e) => Compose(ComposeMode.ReplyAll);
    void ForwardClick(object sender, RoutedEventArgs e) => Compose(ComposeMode.Forward);
    void Compose(ComposeMode mode, string? initialTo = null, string? initialSubject = null, string? initialBody = null)
    {
        if (account == null || offline) return;
        var compose = new Composer(api, account, mode == ComposeMode.New ? null : current, mode, latestSignature, preferences.DarkTheme, initialTo, initialSubject, initialBody) { Owner = this };
        if (compose.ShowDialog() == true) Feedback(Ui.T("messageSent"), toast: true);
    }

    void ThemeClick(object sender, RoutedEventArgs e)
    {
        preferences.DarkTheme = !preferences.DarkTheme;
        ApplyTheme(preferences.DarkTheme);
        if (!testing) preferences.SaveQuietly();
    }

    void OptionsClick(object sender, RoutedEventArgs e) => OpenSettings("global");
    void OpenStorageSettingsClick(object sender, RoutedEventArgs e) => OpenSettings("storage");

    void OpenSettings(string tab)
    {
        if (testing) return;
        var dlg = new SettingsWindow(
            this,
            preferences,
            api,
            latestSignature,
            Version.Text,
            tab,
            onApplyChanges: () => {
                ApplyTheme(preferences.DarkTheme);
                timer.Interval = preferences.SyncInterval;
                UpdateSyncPeriodLabel();
            },
            onAddAccount: () => AddMailboxClick(this, new()),
            onRemoveDirect: async id => {
                api.RemoveDirectAccount(id);
                if (account?.Id == id) account = null;
                await Run(() => Sync(false));
            },
            onSyncNow: () => _ = Run(() => Sync(false)),
            onCheckUpdates: () => _ = Updates(true),
            onSignOutAll: () => _ = Run(() => Reset(true)),
            onSignatureUpdated: nextSig => { latestSignature = nextSig; }
        );
        dlg.ShowDialog();
    }

    async void SignOutClick(object sender, RoutedEventArgs e) => await Run(() => Reset(true));
    async void UpdateClick(object sender, RoutedEventArgs e) => await Updates(true);
    void UpdateFeedback(string message, bool warning = false)
    {
        if (PmPanel.IsVisible) MessageBox.Show(this, message, "Bebest PM", MessageBoxButton.OK,
            warning ? MessageBoxImage.Warning : MessageBoxImage.Information);
        else Feedback(message, warning);
    }
    async Task Updates(bool manual)
    {
        if (checking || testing || PasscodeOverlay.IsVisible) return;
        checkAgain = DateTime.UtcNow.AddHours(6);
        checking = true;
        try {
            var manager = new UpdateManager(Feed);
            if (!manager.IsInstalled) { if (manual) UpdateFeedback(Ui.T("updatesAreAvailableInTheInstalled")); return; }
            var update = await manager.CheckForUpdatesAsync();
            if (update == null) {
                offeredVersion = "";
                SuiteUpdate.Content = UpdateButton.Content = Ui.T("checkForUpdates");
                if (manual) UpdateFeedback(Ui.T("youHaveTheLatestVersion"));
                return;
            }
            var v = update.TargetFullRelease.Version;
            var label = $"V{v.Major}.{v.Minor}";
            SuiteUpdate.Content = UpdateButton.Content = Ui.T("updateTo0", label);
            if (!manual && offeredVersion != label && preferences.Notify)
                tray?.ShowBalloonTip(5000, "Bebest PM", Ui.T("version0IsAvailableOpenThe", label), Forms.ToolTipIcon.Info);
            offeredVersion = label;
            if (!manual || !IsEnabled) return;
            if (MessageBox.Show(this, Ui.T("downloadBebestPm0AndRestart", label), "Bebest PM", MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
            IsEnabled = false;
            Feedback(Ui.T("downloading"));
            await manager.DownloadUpdatesAsync(update);
            closing = true;
            manager.ApplyUpdatesAndRestart(update);
        } catch (UnauthorizedAccessException) {
            closing = false;
            if (manual) UpdateFeedback(Ui.T("updatingInProgramFilesRequiresAdministrator"), true);
        } catch {
            closing = false;
            checkAgain = DateTime.UtcNow.AddMinutes(30);
            if (manual) UpdateFeedback(Ui.T("couldNotCheckForOrDownload"), true);
        } finally { if (manual) IsEnabled = true; checking = false; }
    }
}
