using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace MailBebest;

internal sealed class SettingsWindow : Window
{
    readonly DesktopOptions prefs;
    readonly MailApi api;
    readonly JsonNode? signatureInfo;
    readonly StackPanel contentPanel = new() { Margin = new Thickness(24, 20, 24, 24) };
    readonly ListBox navList = new() { BorderThickness = new Thickness(0), Background = Brushes.Transparent };
    readonly Action onApplyChanges;
    readonly Action onAddAccount;
    readonly Func<string, Task> onRemoveDirect;
    readonly Action onSyncNow;
    readonly Action onCheckUpdates;
    readonly Action onSignOutAll;
    readonly Action<JsonNode> onSignatureUpdated;
    readonly string appVersionLabel;

    sealed record NavItem(string Key, string Icon, string Label);

    readonly NavItem[] Items = [
        new("global", "\uE713", Ui.T("generalSettings")),
        new("accounts", "\uE715", Ui.T("accounts")),
        new("notifications", "\uEA8F", Ui.T("notifications")),
        new("contacts", "\uE77B", Ui.T("groupsAndContacts")),
        new("calendar", "\uE787", Ui.T("calendarAndPm")),
        new("signature", "\uE70F", Ui.T("signature")),
        new("security", "\uE72E", Ui.T("privacyAndPin")),
        new("storage", "\uE8B7", Ui.T("offlineStorage")),
        new("shortcuts", "\uE765", Ui.T("keyboardShortcuts")),
        new("about", "\uE946", Ui.T("about")),
    ];

    public SettingsWindow(
        Window owner,
        DesktopOptions prefs,
        MailApi api,
        JsonNode? signatureInfo,
        string appVersionLabel,
        string initialTab,
        Action onApplyChanges,
        Action onAddAccount,
        Func<string, Task> onRemoveDirect,
        Action onSyncNow,
        Action onCheckUpdates,
        Action onSignOutAll,
        Action<JsonNode> onSignatureUpdated)
    {
        this.prefs = prefs;
        this.api = api;
        this.signatureInfo = signatureInfo;
        this.appVersionLabel = appVersionLabel;
        this.onApplyChanges = onApplyChanges;
        this.onAddAccount = onAddAccount;
        this.onRemoveDirect = onRemoveDirect;
        this.onSyncNow = onSyncNow;
        this.onCheckUpdates = onCheckUpdates;
        this.onSignOutAll = onSignOutAll;
        this.onSignatureUpdated = onSignatureUpdated;

        Owner = owner;
        Title = Ui.T("mailBebestSettings");
        Width = 860;
        Height = 620;
        MinWidth = 720;
        MinHeight = 520;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;

        foreach (var k in new object[] {
            typeof(Button), typeof(TextBox), typeof(PasswordBox), typeof(ComboBox), typeof(ComboBoxItem), typeof(System.Windows.Controls.Primitives.ScrollBar), typeof(ListBoxItem),
            "AppBg", "CardBg", "HeaderBg", "InputBg", "TextBrush", "SubTextBrush", "muted", "LineBrush", "HoverBrush", "RowHoverBrush", "RowSelectBrush",
            "AccentBrush", "AccentHoverBrush", "AccentSoftBrush", "ScrollThumbBrush", "Blue"
        })
            if (owner.Resources.Contains(k)) Resources[k] = owner.Resources[k];

        Background = (Brush)(Resources["AppBg"] ?? Brushes.White);
        Foreground = (Brush)(Resources["TextBrush"] ?? Brushes.Black);

        var root = new Grid();
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(240) });
        root.ColumnDefinitions.Add(new ColumnDefinition());

        var leftDock = new Border {
            Background = (Brush)(Resources["CardBg"] ?? Brushes.White),
            BorderBrush = (Brush)(Resources["LineBrush"] ?? Brushes.LightGray),
            BorderThickness = new Thickness(0, 0, 1, 0),
            Padding = new Thickness(12, 16, 12, 14),
        };
        var leftStack = new DockPanel();
        leftDock.Child = leftStack;

        var title = new TextBlock { Text = Ui.T("settings"), FontSize = 20, FontWeight = FontWeights.Bold, Margin = new Thickness(8, 0, 0, 12) };
        DockPanel.SetDock(title, Dock.Top);
        leftStack.Children.Add(title);

        var profileCard = new Border {
            Background = (Brush)(Resources["InputBg"] ?? Brushes.AliceBlue),
            BorderBrush = (Brush)(Resources["LineBrush"] ?? Brushes.LightGray),
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(12, 10, 12, 10),
            Margin = new Thickness(0, 0, 0, 12),
        };
        var pStack = new StackPanel();
        int acctCount = (api.HasSession ? 1 : 0) + api.DirectAccounts.Count;
        pStack.Children.Add(new TextBlock { Text = Ui.T("myProfiles"), FontWeight = FontWeights.SemiBold, FontSize = 14 });
        pStack.Children.Add(new TextBlock {
            Text = api.HasSession ? Ui.T("pmAccountCount", acctCount) : Ui.T("mailboxCount", acctCount),
            FontSize = 12,
            Foreground = (Brush)(Resources["muted"] ?? Brushes.Gray),
            Margin = new Thickness(0, 2, 0, 0),
        });
        profileCard.Child = pStack;
        DockPanel.SetDock(profileCard, Dock.Top);
        leftStack.Children.Add(profileCard);

        var tpl = new DataTemplate();
        var rowFactory = new FrameworkElementFactory(typeof(StackPanel));
        rowFactory.SetValue(StackPanel.OrientationProperty, Orientation.Horizontal);
        rowFactory.SetValue(FrameworkElement.MarginProperty, new Thickness(10, 8, 10, 8));
        var icoFactory = new FrameworkElementFactory(typeof(TextBlock));
        icoFactory.SetValue(TextBlock.FontFamilyProperty, new FontFamily("Segoe MDL2 Assets"));
        icoFactory.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("Icon"));
        icoFactory.SetValue(TextBlock.FontSizeProperty, 15.0);
        icoFactory.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
        icoFactory.SetValue(FrameworkElement.MarginProperty, new Thickness(0, 0, 10, 0));
        var lblFactory = new FrameworkElementFactory(typeof(TextBlock));
        lblFactory.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("Label"));
        lblFactory.SetValue(TextBlock.FontWeightProperty, FontWeights.SemiBold);
        lblFactory.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
        rowFactory.AppendChild(icoFactory);
        rowFactory.AppendChild(lblFactory);
        tpl.VisualTree = rowFactory;
        navList.ItemTemplate = tpl;
        navList.ItemsSource = Items;
        navList.SelectionChanged += (_, _) => {
            if (navList.SelectedItem is NavItem item) RenderSection(item.Key);
        };
        leftStack.Children.Add(navList);

        var rightScroll = new ScrollViewer {
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Content = contentPanel,
        };

        Grid.SetColumn(leftDock, 0);
        Grid.SetColumn(rightScroll, 1);
        root.Children.Add(leftDock);
        root.Children.Add(rightScroll);
        Content = root;

        var startItem = Items.FirstOrDefault(x => x.Key == initialTab) ?? Items[0];
        navList.SelectedItem = startItem;
    }

    Border Card(UIElement child) => new() {
        Background = (Brush)(Resources["CardBg"] ?? Brushes.White),
        BorderBrush = (Brush)(Resources["LineBrush"] ?? Brushes.LightGray),
        BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(10),
        Padding = new Thickness(16),
        Margin = new Thickness(0, 0, 0, 12),
        Child = child,
    };

    void Header(string title, string sub)
    {
        contentPanel.Children.Clear();
        contentPanel.Children.Add(new TextBlock { Text = title, FontSize = 22, FontWeight = FontWeights.Bold });
        contentPanel.Children.Add(new TextBlock {
            Text = sub,
            FontSize = 12.5,
            TextWrapping = TextWrapping.Wrap,
            Foreground = (Brush)(Resources["muted"] ?? Brushes.Gray),
            Margin = new Thickness(0, 4, 0, 16),
        });
    }

    void RenderSection(string key)
    {
        switch (key) {
            case "global": RenderGlobal(); break;
            case "accounts": RenderAccounts(); break;
            case "notifications": RenderNotifications(); break;
            case "contacts": RenderContacts(); break;
            case "calendar": RenderCalendar(); break;
            case "signature": RenderSignature(); break;
            case "security": RenderSecurity(); break;
            case "storage": RenderStorage(); break;
            case "shortcuts": RenderShortcuts(); break;
            case "about": RenderAbout(); break;
        }
    }

    void SaveAndNotify()
    {
        prefs.SaveQuietly();
        onApplyChanges();
    }

    void RenderGlobal()
    {
        Header(Ui.T("generalSettings"), Ui.T("appearanceStartupAndBehavior"));
        var stack = new StackPanel();

        var dark = new CheckBox { Content = Ui.T("darkMode"), IsChecked = prefs.DarkTheme, Margin = new Thickness(0, 0, 0, 10) };
        var tray = new CheckBox { Content = Ui.T("keepInSystemTrayWhenClosed"), IsChecked = prefs.Tray, Margin = new Thickness(0, 0, 0, 10) };
        var startup = new CheckBox { Content = Ui.T("startWithWindows"), IsChecked = DesktopOptions.IsLaunchWithWindowsEnabled(), Margin = new Thickness(0, 0, 0, 14) };

        stack.Children.Add(dark);
        stack.Children.Add(tray);
        stack.Children.Add(startup);
        var save = new Button { Content = Ui.T("saveChanges"), Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        save.Click += (_, _) => {
            prefs.DarkTheme = dark.IsChecked == true;
            prefs.Tray = tray.IsChecked == true;
            try { DesktopOptions.SetLaunchWithWindows(startup.IsChecked == true); } catch { }
            SaveAndNotify();
            MessageBox.Show(this, Ui.T("settingsSaved"), "Mail Bebest");
        };
        stack.Children.Add(save);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderAccounts()
    {
        Header(Ui.T("accounts"), Ui.T("manageWorkMailboxesOnBebestAm"));
        var listStack = new StackPanel();
        if (api.HasSession) {
            listStack.Children.Add(new TextBlock { Text = Ui.T("bebestPmBebestAmConnected"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 8) });
        } else {
            listStack.Children.Add(new TextBlock { Text = Ui.T("noBebestAmAccountConnected"), Foreground = (Brush)(Resources["muted"] ?? Brushes.Gray), Margin = new Thickness(0, 0, 0, 8) });
        }

        foreach (var d in api.DirectAccounts) {
            var row = new DockPanel { Margin = new Thickness(0, 6, 0, 6) };
            var delBtn = new Button { Content = Ui.T("remove"), Foreground = Brushes.Firebrick, Padding = new Thickness(10, 4, 10, 4) };
            DockPanel.SetDock(delBtn, Dock.Right);
            string id = d.Id;
            delBtn.Click += async (_, _) => {
                await onRemoveDirect(id);
                RenderAccounts();
            };
            row.Children.Add(delBtn);
            row.Children.Add(new TextBlock { Text = $"✉ {d.Email}  ({d.ImapHost}:{d.ImapPort})", VerticalAlignment = VerticalAlignment.Center });
            listStack.Children.Add(row);
        }

        var addBtn = new Button { Content = Ui.T("addAccountOrMailbox"), Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 12, 0, 0) };
        addBtn.Click += (_, _) => { Close(); onAddAccount(); };
        listStack.Children.Add(addBtn);
        contentPanel.Children.Add(Card(listStack));
    }

    void RenderNotifications()
    {
        Header(Ui.T("notificationsAndSync"), Ui.T("chooseHowOftenToCheckFor"));
        var stack = new StackPanel();
        var notify = new CheckBox { Content = Ui.T("showWindowsNotificationsForNewMail"), IsChecked = prefs.Notify, Margin = new Thickness(0, 0, 0, 12) };
        var syncCombo = new ComboBox { Width = 320, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 14) };
        syncCombo.Items.Add(new ComboBoxItem { Tag = "push", Content = Ui.T("checkEvery15Seconds") });
        syncCombo.Items.Add(new ComboBoxItem { Tag = "fetch", Content = Ui.T("checkEveryMinute") });
        syncCombo.Items.Add(new ComboBoxItem { Tag = "manual", Content = Ui.T("onlyWhenRefreshedManually") });
        syncCombo.SelectedItem = syncCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == prefs.SyncMode) ?? syncCombo.Items[0];
        var save = new Button { Content = Ui.T("save"), Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        save.Click += (_, _) => {
            prefs.Notify = notify.IsChecked == true;
            prefs.SyncMode = (syncCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "push";
            SaveAndNotify();
            MessageBox.Show(this, Ui.T("notificationPreferencesUpdated"), "Mail Bebest");
        };
        stack.Children.Add(notify);
        stack.Children.Add(syncCombo);
        stack.Children.Add(save);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderContacts()
    {
        Header(Ui.T("groupsAndContacts"), Ui.T("syncEmployeesAndMailboxesFromThe"));
        var stack = new StackPanel();
        var autoRead = new CheckBox {
            Content = Ui.T("showEmailAddressesFromBebestPm"),
            IsChecked = prefs.SyncContactsFromDb,
            Margin = new Thickness(0, 0, 0, 12),
        };
        var cached = api.Inbox.ReadContacts();
        int dbCount = (cached["directory"] as JsonArray)?.Count ?? 0;
        int recentCount = (cached["recent"] as JsonArray)?.Count ?? 0;
        stack.Children.Add(autoRead);
        stack.Children.Add(new TextBlock { Text = Ui.T("directoryContacts0RecentContacts1", dbCount, recentCount), Margin = new Thickness(0, 0, 0, 12) });
        var btn = new Button { Content = Ui.T("saveAndRefreshContacts"), Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        btn.Click += (_, _) => {
            prefs.SyncContactsFromDb = autoRead.IsChecked == true;
            SaveAndNotify();
            onSyncNow();
            Close();
        };
        stack.Children.Add(btn);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderCalendar()
    {
        Header(Ui.T("calendarAndBebestPm"), Ui.T("linkYourBebestPmAccountDeadlines"));
        var stack = new StackPanel();
        stack.Children.Add(new TextBlock { Text = Ui.T("server0", api.WebOrigin), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock {
            Text = Ui.T("calendarHint"),
            TextWrapping = TextWrapping.Wrap,
            Foreground = (Brush)(Resources["SubTextBrush"] ?? Brushes.Gray),
        });
        contentPanel.Children.Add(Card(stack));
    }

    void RenderSignature()
    {
        Header(Ui.T("signature"), Ui.T("companySignatureFromBebestPmIn"));
        var stack = new StackPanel();
        var langCombo = new ComboBox { Width = 240, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 10) };
        var choices = new (string K, string L)[] { ("auto", Ui.T("auto")), ("am", "Հայերեն (AM)"), ("ru", "Русский (RU)"), ("en", "English (EN)"), ("none", Ui.T("noSignature")) };
        foreach (var (k, l) in choices) langCombo.Items.Add(new ComboBoxItem { Tag = k, Content = l });
        string curLang = signatureInfo?.Str("accountLang") is { Length: > 0 } al ? al : "auto";
        langCombo.SelectedItem = langCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(x => (string)x.Tag == curLang) ?? langCombo.Items[0];

        var phoneBox = new TextBox { Width = 240, HorizontalAlignment = HorizontalAlignment.Left, Text = signatureInfo?.Str("phone") ?? "", Margin = new Thickness(0, 4, 0, 10) };
        var previewBox = new TextBlock { TextWrapping = TextWrapping.Wrap, FontSize = 12, Foreground = (Brush)(Resources["SubTextBrush"] ?? Brushes.Gray), Margin = new Thickness(0, 6, 0, 12) };

        void RefreshPreview()
        {
            string chosen = (langCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "auto";
            if (chosen == "none") { previewBox.Text = Ui.T("noSignatureWillBeAdded"); return; }
            string eff = chosen == "auto" ? (signatureInfo?.Str("effectiveLang") is { Length: > 0 } ef ? ef : "am") : chosen;
            string txt = signatureInfo?["previews"]?[eff]?.Str("text") ?? "";
            previewBox.Text = txt.Length > 0 ? txt : Ui.T("yourCompanySignatureWillUseThe");
        }
        langCombo.SelectionChanged += (_, _) => RefreshPreview();
        RefreshPreview();

        var save = new Button { Content = Ui.T("saveSignature"), Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left, IsEnabled = api.HasSession };
        save.Click += async (_, _) => {
            save.IsEnabled = false;
            try {
                string chosen = (langCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "auto";
                var updated = await api.UpdateSignatureAsync(chosen, phoneBox.Text.Trim());
                onSignatureUpdated(updated);
                MessageBox.Show(this, Ui.T("signatureSavedOnBebestAm"), "Mail Bebest");
            } catch (Exception ex) {
                MessageBox.Show(this, Ui.T("error") + ex.Message, "Mail Bebest");
            } finally {
                save.IsEnabled = api.HasSession;
            }
        };

        stack.Children.Add(new TextBlock { Text = Ui.T("signatureLanguage"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 4) });
        stack.Children.Add(langCombo);
        stack.Children.Add(new TextBlock { Text = Ui.T("phoneNumberOptional"), FontWeight = FontWeights.SemiBold });
        stack.Children.Add(phoneBox);
        stack.Children.Add(previewBox);
        stack.Children.Add(save);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderSecurity()
    {
        Header(Ui.T("privacyAndSecurity"), Ui.T("appPinLockWindowsDpapiAnd"));

        var pinStack = new StackPanel();
        pinStack.Children.Add(new TextBlock {
            Text = prefs.HasPasscode ? Ui.T("pinLockIsOn") : Ui.T("pinLockIsOff"),
            FontWeight = FontWeights.SemiBold,
            Margin = new Thickness(0, 0, 0, 8),
        });
        var pinBox = new PasswordBox { Width = 220, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 0, 0, 10) };
        pinStack.Children.Add(new TextBlock { Text = Ui.T("newPinAtLeast4Characters"), FontSize = 12 });
        pinStack.Children.Add(pinBox);
        var pinRow = new StackPanel { Orientation = Orientation.Horizontal };
        var setPin = new Button { Content = prefs.HasPasscode ? Ui.T("changePin") : Ui.T("enablePinLock"), Style = (Style)Resources["Blue"], Margin = new Thickness(0, 0, 8, 0) };
        setPin.Click += (_, _) => {
            try {
                prefs.SetPasscode(pinBox.Password);
                pinBox.Clear();
                SaveAndNotify();
                RenderSecurity();
                MessageBox.Show(this, Ui.T("pinLockEnabledPbkdf2Sha256"), "Mail Bebest");
            } catch (Exception ex) { MessageBox.Show(this, ex.Message, "Mail Bebest"); }
        };
        pinRow.Children.Add(setPin);
        if (prefs.HasPasscode) {
            var remPin = new Button { Content = Ui.T("disablePin") };
            remPin.Click += (_, _) => {
                prefs.ClearPasscode();
                SaveAndNotify();
                RenderSecurity();
            };
            pinRow.Children.Add(remPin);
        }
        pinStack.Children.Add(pinRow);
        contentPanel.Children.Add(Card(pinStack));

        var infoStack = new StackPanel();
        infoStack.Children.Add(new TextBlock { Text = Ui.T("securityLayers"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        infoStack.Children.Add(new TextBlock {
            Text = Ui.T("storageProtection")
                 + Ui.T("appIsolation") + (Program.IsInstalledInProgramFiles ? Ui.T("protectedProgramFilesFolder") : Program.InstallFolder.TrimEnd('\\')) + ")\n"
                 + Ui.T("linkChecksOnlyVerifiedHttpsLinks"),
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 0, 0, 12),
        });
        var signOut = new Button { Content = Ui.T("signOutOfAllAccountsAnd"), Foreground = Brushes.Firebrick, HorizontalAlignment = HorizontalAlignment.Left };
        signOut.Click += (_, _) => {
            if (MessageBox.Show(this, Ui.T("signOutAndDeleteEncryptedMail"), "Mail Bebest", MessageBoxButton.YesNo) == MessageBoxResult.Yes) {
                Close();
                onSignOutAll();
            }
        };
        infoStack.Children.Add(signOut);
        contentPanel.Children.Add(Card(infoStack));
    }

    void RenderStorage()
    {
        Header(Ui.T("offlineStorageAndWorkingFolder"), Ui.T("protectedProgramFilesFolderAndEncrypted"));
        var stack = new StackPanel();
        var (files, bytes) = api.Inbox.GetStorageStats();
        stack.Children.Add(new TextBlock { Text = Ui.T("installFolder", Program.InstallFolder), TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock { Text = Ui.T("workFolder", api.Inbox.VaultFolder), TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock { Text = Ui.T("encryptedFiles", files, bytes / 1024.0), Margin = new Thickness(0, 0, 0, 14) });

        stack.Children.Add(new TextBlock { Text = Ui.T("mailSyncRange"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        var periodCombo = new ComboBox { Width = 260, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 12) };
        periodCombo.Items.Add(new ComboBoxItem { Tag = "2w", Content = Ui.T("last2Weeks30Messages") });
        periodCombo.Items.Add(new ComboBoxItem { Tag = "1m", Content = Ui.T("lastMonth50Messages") });
        periodCombo.Items.Add(new ComboBoxItem { Tag = "3m", Content = Ui.T("last3Months80Messages") });
        periodCombo.Items.Add(new ComboBoxItem { Tag = "all", Content = Ui.T("maximumHistory100Messages") });
        periodCombo.SelectedItem = periodCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == prefs.SyncPeriod) ?? periodCombo.Items[0];

        var row = new StackPanel { Orientation = Orientation.Horizontal };
        var syncBtn = new Button { Content = Ui.T("saveAndSyncNow"), Style = (Style)Resources["Blue"], Margin = new Thickness(0, 0, 8, 0) };
        syncBtn.Click += (_, _) => {
            prefs.SyncPeriod = (periodCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "2w";
            SaveAndNotify();
            onSyncNow();
            Close();
        };
        var clearBtn = new Button { Content = Ui.T("clearCachedMail") };
        clearBtn.Click += (_, _) => {
            api.Inbox.ClearCacheOnly();
            RenderStorage();
        };
        row.Children.Add(syncBtn);
        row.Children.Add(clearBtn);
        stack.Children.Add(periodCombo);
        stack.Children.Add(row);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderShortcuts()
    {
        Header(Ui.T("keyboardShortcuts"), Ui.T("quickActionsInMailBebest"));
        var stack = new StackPanel();
        var items = new[] {
            Ui.T("ctrlNNewMessage"),
            Ui.T("ctrlRReplyToSender"),
            Ui.T("ctrlShiftRReplyAll"),
            Ui.T("ctrlUMarkReadUnread"),
            Ui.T("ctrlFSearchMailContacts"),
            Ui.T("f5RefreshAndSync"),
            Ui.T("deleteMoveToTrash"),
            Ui.T("ctrlLLockAppWithPin"),
        };
        foreach (var line in items)
            stack.Children.Add(new TextBlock { Text = line, Margin = new Thickness(0, 0, 0, 8), FontSize = 13.5 });
        contentPanel.Children.Add(Card(stack));
    }

    void RenderAbout()
    {
        Header("Mail Bebest", Ui.T("smartTechLlcSecureCompanyEmail"));
        var stack = new StackPanel();
        stack.Children.Add(new TextBlock { Text = appVersionLabel, FontSize = 18, FontWeight = FontWeights.Bold, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock {
            Text = Program.IsInstalledInProgramFiles
                ? Ui.T("installedInTheProtectedProgramFiles")
                : Ui.T("runningFrom", Program.InstallFolder),
            Margin = new Thickness(0, 0, 0, 12),
        });
        var updBtn = new Button { Content = Ui.T("checkForAppUpdatesNow"), Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        updBtn.Click += (_, _) => { Close(); onCheckUpdates(); };
        stack.Children.Add(updBtn);
        contentPanel.Children.Add(Card(stack));
    }
}
