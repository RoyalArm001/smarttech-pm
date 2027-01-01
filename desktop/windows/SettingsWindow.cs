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

    static readonly NavItem[] Items = [
        new("global", "\uE713", "Գլոբալ կարգավորումներ"),
        new("accounts", "\uE715", "Հաշիվներ"),
        new("notifications", "\uEA8F", "Ծանուցումներ"),
        new("contacts", "\uE77B", "Խմբեր և Կոնտակտներ"),
        new("calendar", "\uE787", "Օրացույց և PM"),
        new("signature", "\uE70F", "Ստորագրություն"),
        new("security", "\uE72E", "Գաղտնիություն և PIN"),
        new("storage", "\uE8B7", "Անցանց հիշողություն"),
        new("shortcuts", "\uE765", "Ստեղնաշարի դյուրանցումներ"),
        new("about", "\uE946", "Ծրագրի մասին"),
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
        Title = "Mail Bebest — Կարգավորումներ";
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

        var title = new TextBlock { Text = "Կարգավորումներ", FontSize = 20, FontWeight = FontWeights.Bold, Margin = new Thickness(8, 0, 0, 12) };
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
        pStack.Children.Add(new TextBlock { Text = "Իմ պրոֆիլները", FontWeight = FontWeights.SemiBold, FontSize = 14 });
        pStack.Children.Add(new TextBlock {
            Text = api.HasSession ? $"Smart Tech PM · {acctCount} հաշիվ" : $"{acctCount} միացված փոստարկղ",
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
        Header("Գլոբալ կարգավորումներ", "Արտաքին տեսք, գործարկում և աշխատանքային ռեժիմ։");
        var stack = new StackPanel();

        var dark = new CheckBox { Content = "Մութ թեմա (Dark mode)", IsChecked = prefs.DarkTheme, Margin = new Thickness(0, 0, 0, 10) };
        var tray = new CheckBox { Content = "Փակելիս թողնել ծանուցումների գոտում (Tray)", IsChecked = prefs.Tray, Margin = new Thickness(0, 0, 0, 10) };
        var startup = new CheckBox { Content = "Գործարկել Windows-ի հետ", IsChecked = DesktopOptions.IsLaunchWithWindowsEnabled(), Margin = new Thickness(0, 0, 0, 14) };

        stack.Children.Add(dark);
        stack.Children.Add(tray);
        stack.Children.Add(startup);
        stack.Children.Add(new TextBlock { Text = "Մեկնարկային բաժին", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 4, 0, 6) });
        var startCombo = new ComboBox { Width = 280, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 14) };
        startCombo.Items.Add(new ComboBoxItem { Tag = "mail", Content = "Mail Bebest (Փոստարկղ)" });
        startCombo.Items.Add(new ComboBoxItem { Tag = "pm", Content = "Smart Tech PM (Աշխատանքային տարածք)" });
        startCombo.SelectedItem = startCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == prefs.DefaultStartModule) ?? startCombo.Items[0];
        stack.Children.Add(startCombo);

        var save = new Button { Content = "Պահպանել փոփոխությունները", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        save.Click += (_, _) => {
            prefs.DarkTheme = dark.IsChecked == true;
            prefs.Tray = tray.IsChecked == true;
            prefs.DefaultStartModule = (startCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "mail";
            try { DesktopOptions.SetLaunchWithWindows(startup.IsChecked == true); } catch { }
            SaveAndNotify();
            MessageBox.Show(this, "Կարգավորումները պահպանվեցին։", "Mail Bebest");
        };
        stack.Children.Add(save);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderAccounts()
    {
        Header("Հաշիվներ", "Կառավարեք ձեր կորպորատիվ bebest.am և ուղղակի IMAP/SMTP փոստարկղերը։");
        var listStack = new StackPanel();
        if (api.HasSession) {
            listStack.Children.Add(new TextBlock { Text = "✓ Smart Tech PM (bebest.am) — միացված է", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 8) });
        } else {
            listStack.Children.Add(new TextBlock { Text = "bebest.am հաշիվը միացված չէ։", Foreground = (Brush)(Resources["muted"] ?? Brushes.Gray), Margin = new Thickness(0, 0, 0, 8) });
        }

        foreach (var d in api.DirectAccounts) {
            var row = new DockPanel { Margin = new Thickness(0, 6, 0, 6) };
            var delBtn = new Button { Content = "Հեռացնել", Foreground = Brushes.Firebrick, Padding = new Thickness(10, 4, 10, 4) };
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

        var addBtn = new Button { Content = "＋ Ավելացնել նոր հաշիվ / փոստարկղ", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 12, 0, 0) };
        addBtn.Click += (_, _) => { Close(); onAddAccount(); };
        listStack.Children.Add(addBtn);
        contentPanel.Children.Add(Card(listStack));
    }

    void RenderNotifications()
    {
        Header("Ծանուցումներ և համաժամացում", "Ընտրեք նոր նամակների ստուգման հաճախականությունը (BlueMail ռեժիմներ)։");
        var stack = new StackPanel();
        var notify = new CheckBox { Content = "Ցուցադրել Windows ծանուցումներ նոր նամակների և թարմացումների համար", IsChecked = prefs.Notify, Margin = new Thickness(0, 0, 0, 12) };
        var syncCombo = new ComboBox { Width = 320, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 14) };
        syncCombo.Items.Add(new ComboBoxItem { Tag = "push", Content = "Direct Push (ակնթարթային՝ 15 վրկ)" });
        syncCombo.Items.Add(new ComboBoxItem { Tag = "fetch", Content = "Frequent Fetch (հաճախակի՝ 1 րոպե)" });
        syncCombo.Items.Add(new ComboBoxItem { Tag = "manual", Content = "Manual (միայն ձեռքով թարմացնելիս)" });
        syncCombo.SelectedItem = syncCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == prefs.SyncMode) ?? syncCombo.Items[0];
        var save = new Button { Content = "Պահպանել", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        save.Click += (_, _) => {
            prefs.Notify = notify.IsChecked == true;
            prefs.SyncMode = (syncCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "push";
            SaveAndNotify();
            MessageBox.Show(this, "Ծանուցումների ռեժիմը թարմացվեց։", "Mail Bebest");
        };
        stack.Children.Add(notify);
        stack.Children.Add(syncCombo);
        stack.Children.Add(save);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderContacts()
    {
        Header("Խմբեր և Կոնտակտներ", "Smart Tech PM բազայի բոլոր աշխատակիցների և փոստարկղերի ավտոմատ ընթերցում։");
        var stack = new StackPanel();
        var autoRead = new CheckBox {
            Content = "Ավտոմատ կարդալ Smart Tech PM բազայի բոլոր էլ․ հասցեները Կոնտակտներ բաժնում",
            IsChecked = prefs.SyncContactsFromDb,
            Margin = new Thickness(0, 0, 0, 12),
        };
        var cached = api.Inbox.ReadContacts();
        int dbCount = (cached["directory"] as JsonArray)?.Count ?? 0;
        int recentCount = (cached["recent"] as JsonArray)?.Count ?? 0;
        stack.Children.Add(autoRead);
        stack.Children.Add(new TextBlock { Text = $"Բազայից համաժամացված կոնտակտներ՝ {dbCount} · Վերջին զրուցակիցներ՝ {recentCount}", Margin = new Thickness(0, 0, 0, 12) });
        var btn = new Button { Content = "Պահպանել և թարմացնել կոնտակտները", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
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
        Header("Օրացույց և Smart Tech PM", "Կապ Smart Tech PM հաշվի, առաջադրանքների վերջնաժամկետների և հանդիպումների հետ։");
        var stack = new StackPanel();
        stack.Children.Add(new TextBlock { Text = $"Սերվեր՝ {api.WebOrigin}", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock {
            Text = "Օրացույցն ու Առաջադրանքները սինխրոնիզացվում են ձեր bebest.am հաշվից և պահպանվում են անցանց դիտման համար՝ ձեր օգտահաշվի գաղտնագրված պահոցում։",
            TextWrapping = TextWrapping.Wrap,
            Foreground = (Brush)(Resources["SubTextBrush"] ?? Brushes.Gray),
        });
        contentPanel.Children.Add(Card(stack));
    }

    void RenderSignature()
    {
        Header("Ստորագրություն", "3-լեզու կորպորատիվ ստորագրություն (AM / RU / EN / Ավտո) Smart Tech PM-ից։");
        var stack = new StackPanel();
        var langCombo = new ComboBox { Width = 240, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 10) };
        var choices = new (string K, string L)[] { ("auto", "Ավտո"), ("am", "Հայերեն (AM)"), ("ru", "Русский (RU)"), ("en", "English (EN)"), ("none", "Առանց ստորագրության") };
        foreach (var (k, l) in choices) langCombo.Items.Add(new ComboBoxItem { Tag = k, Content = l });
        string curLang = signatureInfo?.Str("accountLang") is { Length: > 0 } al ? al : "auto";
        langCombo.SelectedItem = langCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(x => (string)x.Tag == curLang) ?? langCombo.Items[0];

        var phoneBox = new TextBox { Width = 240, HorizontalAlignment = HorizontalAlignment.Left, Text = signatureInfo?.Str("phone") ?? "", Margin = new Thickness(0, 4, 0, 10) };
        var previewBox = new TextBlock { TextWrapping = TextWrapping.Wrap, FontSize = 12, Foreground = (Brush)(Resources["SubTextBrush"] ?? Brushes.Gray), Margin = new Thickness(0, 6, 0, 12) };

        void RefreshPreview()
        {
            string chosen = (langCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "auto";
            if (chosen == "none") { previewBox.Text = "Ստորագրություն չի ավելացվի։"; return; }
            string eff = chosen == "auto" ? (signatureInfo?.Str("effectiveLang") is { Length: > 0 } ef ? ef : "am") : chosen;
            string txt = signatureInfo?["previews"]?[eff]?.Str("text") ?? "";
            previewBox.Text = txt.Length > 0 ? txt : "Ստորագրությունը կկազմվի սերվերի կորպորատիվ ձևանմուշով։";
        }
        langCombo.SelectionChanged += (_, _) => RefreshPreview();
        RefreshPreview();

        var save = new Button { Content = "Պահպանել ստորագրությունը", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left, IsEnabled = api.HasSession };
        save.Click += async (_, _) => {
            save.IsEnabled = false;
            try {
                string chosen = (langCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "auto";
                var updated = await api.UpdateSignatureAsync(chosen, phoneBox.Text.Trim());
                onSignatureUpdated(updated);
                MessageBox.Show(this, "Ստորագրությունը պահպանվեց bebest.am-ում։", "Mail Bebest");
            } catch (Exception ex) {
                MessageBox.Show(this, "Սխալ՝ " + ex.Message, "Mail Bebest");
            } finally {
                save.IsEnabled = api.HasSession;
            }
        };

        stack.Children.Add(new TextBlock { Text = "Լեզու", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 4) });
        stack.Children.Add(langCombo);
        stack.Children.Add(new TextBlock { Text = "Հեռախոսահամար (ըստ ցանկության)", FontWeight = FontWeights.SemiBold });
        stack.Children.Add(phoneBox);
        stack.Children.Add(previewBox);
        stack.Children.Add(save);
        contentPanel.Children.Add(Card(stack));
    }

    void RenderSecurity()
    {
        Header("Գաղտնիություն և անվտանգություն", "Հավելվածի PIN կողպեք, Windows DPAPI + AES-256-GCM գաղտնագրում և տվյալների պաշտպանություն։");

        var pinStack = new StackPanel();
        pinStack.Children.Add(new TextBlock {
            Text = prefs.HasPasscode ? "🔒 Կողպման PIN կոդը ՄԻԱՑՎԱԾ է։" : "🔓 Կողպման PIN կոդը միացված չէ։",
            FontWeight = FontWeights.SemiBold,
            Margin = new Thickness(0, 0, 0, 8),
        });
        var pinBox = new PasswordBox { Width = 220, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 0, 0, 10) };
        pinStack.Children.Add(new TextBlock { Text = "Նոր PIN կոդ (առնվազն 4 նիշ)", FontSize = 12 });
        pinStack.Children.Add(pinBox);
        var pinRow = new StackPanel { Orientation = Orientation.Horizontal };
        var setPin = new Button { Content = prefs.HasPasscode ? "Թարմացնել PIN-ը" : "Միացնել PIN կողպեք", Style = (Style)Resources["Blue"], Margin = new Thickness(0, 0, 8, 0) };
        setPin.Click += (_, _) => {
            try {
                prefs.SetPasscode(pinBox.Password);
                pinBox.Clear();
                SaveAndNotify();
                RenderSecurity();
                MessageBox.Show(this, "PIN կողպեքը միացվեց (PBKDF2-SHA256)։", "Mail Bebest");
            } catch (Exception ex) { MessageBox.Show(this, ex.Message, "Mail Bebest"); }
        };
        pinRow.Children.Add(setPin);
        if (prefs.HasPasscode) {
            var remPin = new Button { Content = "Անջատել PIN-ը" };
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
        infoStack.Children.Add(new TextBlock { Text = "Անվտանգության շերտեր", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        infoStack.Children.Add(new TextBlock {
            Text = "• Տեղային պահոց՝ AES-256-GCM + Windows DPAPI CurrentUser + խիստ օգտահաշվի NTFS ACL\n"
                 + "• Ծրագրի ֆայլերը՝ մեկուսացված տվյալների պանակից (" + (Program.IsInstalledInProgramFiles ? "Program Files պաշտպանված պանակ" : Program.InstallFolder.TrimEnd('\\')) + ")\n"
                 + "• Հղումների ստուգում՝ թույլատրվում են միայն ստուգված HTTPS հղումները",
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 0, 0, 12),
        });
        var signOut = new Button { Content = "Դուրս գալ բոլոր հաշիվներից և մաքրել պահոցը", Foreground = Brushes.Firebrick, HorizontalAlignment = HorizontalAlignment.Left };
        signOut.Click += (_, _) => {
            if (MessageBox.Show(this, "Դուրս գալ և ջնջե՞լ այս սարքում պահպանված գաղտնագրված նամակներն ու մուտքերը։", "Mail Bebest", MessageBoxButton.YesNo) == MessageBoxResult.Yes) {
                Close();
                onSignOutAll();
            }
        };
        infoStack.Children.Add(signOut);
        contentPanel.Children.Add(Card(infoStack));
    }

    void RenderStorage()
    {
        Header("Անցանց հիշողություն և աշխատանքային պանակ", "Պաշտպանված ծրագրային պանակ (Program Files) և գաղտնագրված անհատական պահոց։");
        var stack = new StackPanel();
        var (files, bytes) = api.Inbox.GetStorageStats();
        stack.Children.Add(new TextBlock { Text = $"Ծրագրի տեղադրման պանակ (Սահմանափակ / Read-only): {Program.InstallFolder}", TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock { Text = $"Օգտատիրոջ գաղտնագրված աշխատանքային պանակ: {api.Inbox.VaultFolder}", TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock { Text = $"Պահպանված գաղտնագրված ֆայլեր՝ {files} ({bytes / 1024.0:0.0} ԿԲ)", Margin = new Thickness(0, 0, 0, 14) });

        stack.Children.Add(new TextBlock { Text = "Նամակների համաժամացման խորություն", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
        var periodCombo = new ComboBox { Width = 260, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(8, 5, 8, 5), Margin = new Thickness(0, 0, 0, 12) };
        periodCombo.Items.Add(new ComboBoxItem { Tag = "2w", Content = "Վերջին 2 շաբաթը (30 նամակ)" });
        periodCombo.Items.Add(new ComboBoxItem { Tag = "1m", Content = "Վերջին 1 ամիսը (50 նամակ)" });
        periodCombo.Items.Add(new ComboBoxItem { Tag = "3m", Content = "Վերջին 3 ամիսը (80 նամակ)" });
        periodCombo.Items.Add(new ComboBoxItem { Tag = "all", Content = "Առավելագույն պատմություն (100 նամակ)" });
        periodCombo.SelectedItem = periodCombo.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == prefs.SyncPeriod) ?? periodCombo.Items[0];

        var row = new StackPanel { Orientation = Orientation.Horizontal };
        var syncBtn = new Button { Content = "Հիշել և համաժամացնել հիմա", Style = (Style)Resources["Blue"], Margin = new Thickness(0, 0, 8, 0) };
        syncBtn.Click += (_, _) => {
            prefs.SyncPeriod = (periodCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "2w";
            SaveAndNotify();
            onSyncNow();
            Close();
        };
        var clearBtn = new Button { Content = "Մաքրել քեշավորված նամակները" };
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
        Header("Ստեղնաշարի դյուրանցումներ", "Արագ գործողություններ Mail Bebest-ում։");
        var stack = new StackPanel();
        var items = new[] {
            "Ctrl + N  —  Նոր նամակ",
            "Ctrl + R  —  Պատասխանել ուղարկողին",
            "Ctrl + Shift + R  —  Պատասխանել բոլորին",
            "Ctrl + U  —  Նշել կարդացված / չկարդացված",
            "Ctrl + F  —  Որոնում նամակներում / կոնտակտներում",
            "F5  —  Թարմացնել և համաժամացնել",
            "Delete  —  Տեղափոխել աղբարկղ",
            "Ctrl + L  —  Կողպել հավելվածը PIN կոդով",
        };
        foreach (var line in items)
            stack.Children.Add(new TextBlock { Text = line, Margin = new Thickness(0, 0, 0, 8), FontSize = 13.5 });
        contentPanel.Children.Add(Card(stack));
    }

    void RenderAbout()
    {
        Header("Mail Bebest", "Smart Tech LLC — Պաշտպանված կորպորատիվ փոստ և Smart Tech PM հաճախորդ։");
        var stack = new StackPanel();
        stack.Children.Add(new TextBlock { Text = appVersionLabel, FontSize = 18, FontWeight = FontWeights.Bold, Margin = new Thickness(0, 0, 0, 6) });
        stack.Children.Add(new TextBlock {
            Text = Program.IsInstalledInProgramFiles
                ? "✓ Տեղադրված է Program Files պաշտպանված համակարգային պանակում (PerMachine MSI)։"
                : $"Աշխատում է պանակից՝ {Program.InstallFolder}",
            Margin = new Thickness(0, 0, 0, 12),
        });
        var updBtn = new Button { Content = "↻ Ստուգել հեռակա թարմացումները հիմա", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Left };
        updBtn.Click += (_, _) => { Close(); onCheckUpdates(); };
        stack.Children.Add(updBtn);
        contentPanel.Children.Add(Card(stack));
    }
}
