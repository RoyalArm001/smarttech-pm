using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace MailBebest;

public partial class MainWindow
{
    List<PmProjectRow> pmProjects = [];
    List<PmTaskRow> pmTasks = [];
    long pmMeId;

    internal void SwitchModule(string module)
    {
        activeModule = module;
        MailModuleGrid.Visibility = module == "mail" ? Visibility.Visible : Visibility.Collapsed;
        ContactsModuleGrid.Visibility = module == "contacts" ? Visibility.Visible : Visibility.Collapsed;
        CalendarModuleGrid.Visibility = module == "calendar" ? Visibility.Visible : Visibility.Collapsed;
        TasksModuleGrid.Visibility = module == "tasks" ? Visibility.Visible : Visibility.Collapsed;
        PmModuleGrid.Visibility = module == "pm" ? Visibility.Visible : Visibility.Collapsed;
        UpdateRailButtons();
        if (module == "contacts") RefreshContactsUi();
        else if (module is "calendar" or "tasks" or "pm") RefreshPmUiFromCache();
    }

    void UpdateRailButtons()
    {
        void StyleRail(Button? b, bool active) {
            if (b == null) return;
            b.FontWeight = active ? FontWeights.SemiBold : FontWeights.Normal;
            b.Background = active ? (Brush)(Resources["AccentSoftBrush"] ?? Brushes.LightBlue) : Brushes.Transparent;
            b.Foreground = active ? (Brush)(Resources["AccentBrush"] ?? Brushes.DodgerBlue) : (Brush)(Resources["SubTextBrush"] ?? Brushes.Gray);
        }
        StyleRail(NavMailBtn, activeModule == "mail");
        StyleRail(NavCalendarBtn, activeModule == "calendar");
        StyleRail(NavContactsBtn, activeModule == "contacts");
        StyleRail(NavTasksBtn, activeModule == "tasks");
        StyleRail(NavPmBtn, activeModule == "pm");
        if (LockPinTopBtn != null)
            LockPinTopBtn.Visibility = preferences.HasPasscode ? Visibility.Visible : Visibility.Collapsed;
    }

    void LockPinClick(object sender, RoutedEventArgs e) => LockWorkspaceIfConfigured();

    void NavMailClick(object sender, RoutedEventArgs e) => SwitchModule("mail");
    void NavCalendarClick(object sender, RoutedEventArgs e) => SwitchModule("calendar");
    void NavContactsClick(object sender, RoutedEventArgs e) => SwitchModule("contacts");
    void NavTasksClick(object sender, RoutedEventArgs e) => SwitchModule("tasks");
    void NavPmClick(object sender, RoutedEventArgs e) => ShowSection(true);

    void ApplyLaunchStateBeforeLoad(string rawArg)
    {
        if (rawArg.Contains("--pm", StringComparison.OrdinalIgnoreCase))
            ShowSection(true);
        else if (rawArg.StartsWith("mailbebest://", StringComparison.OrdinalIgnoreCase))
            activeModule = "mail";
    }

    internal void HandleLaunchArgument(string rawArg)
    {
        Restore();
        if (string.IsNullOrWhiteSpace(rawArg)) return;
        if (rawArg.Contains("--pm", StringComparison.OrdinalIgnoreCase)) {
            ShowSection(true);
            return;
        }
        if (rawArg.StartsWith("mailbebest://", StringComparison.OrdinalIgnoreCase)) ShowSection(false);
        if (rawArg.StartsWith("mailbebest://compose", StringComparison.OrdinalIgnoreCase)) {
            SwitchModule("mail");
            string toAddr = "";
            string subj = "";
            int qIdx = rawArg.IndexOf('?');
            if (qIdx >= 0) {
                foreach (var kv in rawArg[(qIdx + 1)..].Split('&', StringSplitOptions.RemoveEmptyEntries)) {
                    var parts = kv.Split('=', 2);
                    string k = Uri.UnescapeDataString(parts[0]);
                    string v = parts.Length > 1 ? Uri.UnescapeDataString(parts[1].Replace('+', ' ')) : "";
                    if (k.Equals("to", StringComparison.OrdinalIgnoreCase)) toAddr = v;
                    else if (k.Equals("subject", StringComparison.OrdinalIgnoreCase)) subj = v;
                }
            }
            Compose(ComposeMode.New, toAddr, subj);
            return;
        }
        if (rawArg.StartsWith("mailbebest://", StringComparison.OrdinalIgnoreCase)) {
            SwitchModule("mail");
        }
    }

    internal void LockWorkspaceIfConfigured()
    {
        if (!preferences.HasPasscode) return;
        PasscodeInput.Clear();
        PasscodeError.Text = "";
        Suite.Visibility = Visibility.Collapsed;
        PasscodeOverlay.Visibility = Visibility.Visible;
        PasscodeInput.Focus();
    }

    void UnlockPasscodeClick(object sender, RoutedEventArgs e)
    {
        if (preferences.VerifyPasscode(PasscodeInput.Password)) {
            PasscodeInput.Clear();
            PasscodeError.Text = "";
            PasscodeOverlay.Visibility = Visibility.Collapsed;
            Suite.Visibility = Visibility.Visible;
            if (PmPanel.IsVisible && !testing) _ = LoadPm();
        } else {
            PasscodeError.Text = "Սխալ PIN կոդ։ Փորձեք նորից։";
            PasscodeInput.SelectAll();
        }
    }

    void PasscodeKey(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter) UnlockPasscodeClick(sender, e);
    }

    internal async Task SyncDirectoryContactsAsync(bool quiet = false)
    {
        if (!api.HasSession || (!preferences.SyncContactsFromDb && !testing)) return;
        try {
            var res = await api.LoadContactsAsync();
            var dirArr = res.Items("contacts");
            var existing = api.Inbox.ReadContacts();
            existing["directory"] = dirArr.DeepClone();
            api.Inbox.SaveContacts(existing);
            RefreshContactsUi();
        } catch {
            if (!quiet) RefreshContactsUi();
        }
    }

    internal void RefreshContactsUi()
    {
        var cached = api.Inbox.ReadContacts();
        string q = ContactSearchBox?.Text ?? "";
        var list = BlueMailData.BuildContactList(cached, q);
        if (ContactsList != null) ContactsList.ItemsSource = list;
    }

    async void SyncContactsClick(object sender, RoutedEventArgs e)
    {
        await SyncDirectoryContactsAsync(false);
        Feedback("Կոնտակտները թարմացվել են բազայից։");
    }

    void ContactSearchChanged(object sender, TextChangedEventArgs e) => RefreshContactsUi();

    void ContactSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (ContactsList.SelectedItem is not ContactEntry c) {
            ContactDetailCard.Visibility = Visibility.Collapsed;
            ContactDetailEmpty.Visibility = Visibility.Visible;
            return;
        }
        ContactDetailEmpty.Visibility = Visibility.Collapsed;
        ContactDetailCard.Visibility = Visibility.Visible;
        ContactDetailName.Text = c.DisplayName;
        ContactDetailEmail.Text = c.Email;
        ContactDetailInitials.Text = c.Initials;
        if (ContactDetailAvatar != null) {
            ContactDetailAvatar.Background = new BrushConverter().ConvertFromString(c.Tint) as Brush
                ?? (Brush)(Resources["AccentSoftBrush"] ?? Brushes.LightBlue);
        }
        ContactDetailSub.Text = c.Subtitle.Length > 0 ? c.Subtitle : (c.Source == "corporate" ? "Կորպորատիվ կոնտակտ" : "Վերջին զրուցակից");
        ContactDetailLastMail.Text = c.LastSubject.Length > 0 ? $"Վերջին նամակ՝ «{c.LastSubject}»" : "";
    }

    void ContactRowQuickEmailClick(object sender, RoutedEventArgs e)
    {
        if ((sender as Button)?.Tag is not ContactEntry c) return;
        SwitchModule("mail");
        Compose(ComposeMode.New, c.Email);
    }

    void ContactRowQuickTaskClick(object sender, RoutedEventArgs e)
    {
        if ((sender as Button)?.Tag is not ContactEntry c) return;
        OpenQuickTaskDialog(initialTitle: "", initialDesc: $"Կոնտակտ՝ {c.DisplayName} <{c.Email}>", assigneeId: c.UserId);
    }

    void CopyContactEmailClick(object sender, RoutedEventArgs e)
    {
        if (ContactsList.SelectedItem is not ContactEntry c || string.IsNullOrWhiteSpace(c.Email)) return;
        try { Clipboard.SetText(c.Email); Feedback($"Պատճենված է՝ {c.Email}", toast: true); }
        catch { Feedback(c.Email, toast: true); }
    }

    void ComposeToSelectedContactClick(object sender, RoutedEventArgs e)
    {
        if (ContactsList.SelectedItem is not ContactEntry c) return;
        SwitchModule("mail");
        Compose(ComposeMode.New, c.Email);
    }

    void AssignTaskToContactClick(object sender, RoutedEventArgs e)
    {
        if (ContactsList.SelectedItem is not ContactEntry c) return;
        OpenQuickTaskDialog(initialTitle: "", initialDesc: $"Կոնտակտ՝ {c.DisplayName} <{c.Email}>", assigneeId: c.UserId);
    }

    internal async Task SyncPmStateAsync()
    {
        if (!api.HasSession) return;
        try {
            var state = await api.LoadPmStateAsync();
            if (state is JsonObject obj) api.Inbox.SavePmState(obj);
            RefreshPmUiFromCache();
        } catch {
            RefreshPmUiFromCache();
        }
    }

    internal void RefreshPmUiFromCache()
    {
        var cached = api.Inbox.ReadPmState();
        var (projects, tasks, meName, meEmail, meId) = BlueMailData.ParsePmState(cached);
        pmProjects = projects;
        pmTasks = tasks;
        pmMeId = meId;

        int openCnt = tasks.Count(t => t.Status != "done");
        int overdueCnt = tasks.Count(t => t.IsOverdue);
        int contactsCnt = BlueMailData.BuildContactList(api.Inbox.ReadContacts()).Count;
        if (PmKpiProjects != null) PmKpiProjects.Text = projects.Count.ToString();
        if (PmKpiOpenTasks != null) PmKpiOpenTasks.Text = openCnt.ToString();
        if (PmKpiOverdue != null) PmKpiOverdue.Text = overdueCnt.ToString();
        if (PmKpiContacts != null) PmKpiContacts.Text = contactsCnt.ToString();
        if (PmUserSummary != null) {
            PmUserSummary.Text = meName.Length > 0
                ? $"{meName} ({meEmail})  ·  Նախագծեր՝ {projects.Count}  ·  Ակտիվ առաջադրանքներ՝ {openCnt}"
                : "Աշխատեք ձեր Smart Tech PM հաշվով և անցեք Mail Bebest մեկ սեղմումով։";
        }
        if (PmProjectsList != null) PmProjectsList.ItemsSource = projects;
        if (TasksList != null) {
            var orderedTasks = tasks
                .OrderBy(t => t.Status == "done" ? 1 : 0)
                .ThenByDescending(t => t.AssigneeId == meId)
                .ThenBy(t => t.DueDate ?? DateTime.MaxValue)
                .ToList();
            TasksList.ItemsSource = orderedTasks;
        }
        if (CalendarList != null) {
            CalendarList.ItemsSource = tasks
                .Where(t => t.DueDate.HasValue && t.Status != "done")
                .OrderBy(t => t.DueDate)
                .ToList();
        }
    }

    async void RefreshPmModuleClick(object sender, RoutedEventArgs e)
    {
        await SyncPmStateAsync();
        Feedback("Օրացույցն ու առաջադրանքները թարմացվել են։");
    }

    void OpenWebPmClick(object sender, RoutedEventArgs e) => ShowSection(true);

    void TaskEmailAssigneeClick(object sender, RoutedEventArgs e)
    {
        if ((sender as Button)?.Tag is not PmTaskRow task) return;
        SwitchModule("mail");
        Compose(ComposeMode.New, task.AssigneeEmail, task.Title);
    }

    async void TaskCompleteClick(object sender, RoutedEventArgs e)
    {
        if ((sender as Button)?.Tag is not PmTaskRow task || offline || !api.HasSession) return;
        await Run(async () => {
            await api.CompletePmTaskAsync(task.Id);
            await SyncPmStateAsync();
            Feedback($"Առաջադրանքը «{task.Title}» ավարտված է։");
        });
    }

    void CreateTaskFromMailClick(object sender, RoutedEventArgs e)
    {
        if (current == null || offline || !api.HasSession) return;
        string subj = current.Str("subject");
        string from = Letter.Name(current.Items("from").FirstOrDefault());
        string snippet = current.Str("text");
        if (snippet.Length > 600) snippet = snippet[..600] + "…";
        OpenQuickTaskDialog(subj, $"Նամակից ({from}):\n\n{snippet}", null);
    }

    void NewPmTaskClick(object sender, RoutedEventArgs e) => OpenQuickTaskDialog("", "", pmMeId > 0 ? pmMeId : null);

    void OpenQuickTaskDialog(string initialTitle, string initialDesc, long? assigneeId)
    {
        if (!api.HasSession) {
            Feedback("Առաջադրանք ստեղծելու համար մուտք գործեք bebest.am հաշվով։", true);
            return;
        }
        if (pmProjects.Count == 0) {
            Feedback("Նախ թարմացրեք նախագծերը Smart Tech PM-ից։", true);
            return;
        }
        var dlg = new Window {
            Title = "Նոր առաջադրանք Smart Tech PM-ում",
            Width = 520,
            SizeToContent = SizeToContent.Height,
            WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Owner = this,
            Background = (Brush)Resources["CardBg"],
            Foreground = (Brush)Resources["TextBrush"],
            FontSize = 14,
        };
        var root = new StackPanel { Margin = new Thickness(20) };
        var projCombo = new ComboBox { Margin = new Thickness(0, 4, 0, 10), Padding = new Thickness(8, 5, 8, 5) };
        foreach (var p in pmProjects) projCombo.Items.Add(new ComboBoxItem { Tag = p.Id, Content = p.Name });
        projCombo.SelectedIndex = 0;

        var titleBox = new TextBox { Text = initialTitle, Margin = new Thickness(0, 4, 0, 10), MaxLength = 200 };
        var descBox = new TextBox {
            Text = initialDesc, Height = 100, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Margin = new Thickness(0, 4, 0, 10),
        };
        var dueBox = new TextBox { Text = DateTime.Today.AddDays(2).ToString("yyyy-MM-dd") + " 18:00", Margin = new Thickness(0, 4, 0, 14) };

        root.Children.Add(new TextBlock { Text = "Նախագիծ", FontWeight = FontWeights.SemiBold });
        root.Children.Add(projCombo);
        root.Children.Add(new TextBlock { Text = "Առաջադրանքի վերնագիր", FontWeight = FontWeights.SemiBold });
        root.Children.Add(titleBox);
        root.Children.Add(new TextBlock { Text = "Նկարագրություն", FontWeight = FontWeights.SemiBold });
        root.Children.Add(descBox);
        root.Children.Add(new TextBlock { Text = "Վերջնաժամկետ (YYYY-MM-DD HH:MM)", FontWeight = FontWeights.SemiBold });
        root.Children.Add(dueBox);

        var createBtn = new Button { Content = "Ստեղծել առաջադրանք", Style = (Style)Resources["Blue"], HorizontalAlignment = HorizontalAlignment.Right };
        createBtn.Click += async (_, _) => {
            if (string.IsNullOrWhiteSpace(titleBox.Text)) return;
            long pid = (long)(projCombo.SelectedItem as ComboBoxItem)!.Tag;
            createBtn.IsEnabled = false;
            try {
                await api.CreatePmTaskAsync(pid, titleBox.Text.Trim(), descBox.Text.Trim(), "medium", assigneeId ?? (pmMeId > 0 ? pmMeId : null), dueBox.Text.Trim());
                dlg.DialogResult = true;
                await SyncPmStateAsync();
                Feedback("Առաջադրանքը ստեղծվեց Smart Tech PM-ում։");
            } catch (Exception ex) {
                MessageBox.Show(dlg, ex.Message, "Smart Tech PM");
            } finally {
                createBtn.IsEnabled = true;
            }
        };
        root.Children.Add(createBtn);
        dlg.Content = root;
        dlg.ShowDialog();
    }
}
