using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace MailBebest;

internal enum ComposeMode { New, Reply, ReplyAll, Forward }

internal sealed class Composer : Window
{
    readonly TextBox to = new(), cc = new(), subject = new() { MaxLength = 300 };
    readonly TextBox body = new() { AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MaxLength = 100000,
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalContentAlignment = VerticalAlignment.Top };
    readonly ComboBox sigLang = new() { Width = 175, Padding = new Thickness(8, 4, 8, 4) };
    readonly TextBlock sigPreview = new() { FontSize = 11.5, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 0), Opacity = 0.8 };
    readonly List<string> paths = [];
    readonly WrapPanel files = new();
    readonly TextBlock attMeta = new() { FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 8, 0) };
    readonly TextBlock error = new() { Foreground = Brushes.Firebrick, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(6) };
    readonly Button send = new() { Content = Ui.T("send"), MinWidth = 130 };
    readonly MailApi api;
    readonly Account sender;
    readonly JsonNode? signatureInfo;
    readonly string replyId, referencesHeader;
    bool sent, sending;

    sealed record SigChoice(string Key, string Label)
    {
        public override string ToString() => Label;
    }

    public Composer(MailApi api, Account sender, JsonNode? original, ComposeMode mode, JsonNode? signature = null, bool darkTheme = false, string? initialTo = null, string? initialSubject = null, string? initialBody = null)
    {
        this.api = api;
        this.sender = sender;
        this.signatureInfo = sender.IsDirect ? null : signature;
        bool isReply = mode is ComposeMode.Reply or ComposeMode.ReplyAll;
        replyId = isReply ? original.Str("messageId") : "";
        var origRefs = original.Str("references");
        referencesHeader = isReply && replyId != ""
            ? (origRefs != "" ? origRefs + " " + replyId : replyId)
            : "";

        if (!string.IsNullOrWhiteSpace(initialTo)) to.Text = initialTo.Trim();
        if (!string.IsNullOrWhiteSpace(initialSubject)) subject.Text = initialSubject.Trim();
        if (!string.IsNullOrWhiteSpace(initialBody)) body.Text = initialBody;

        Title = (mode switch {
            ComposeMode.Reply => Ui.T("replyTitle"),
            ComposeMode.ReplyAll => Ui.T("replyAll"),
            ComposeMode.Forward => Ui.T("forwardTitle"),
            _ => Ui.T("newMessage"),
        }) + "   •   " + sender.Email;
        Width = 760; Height = 670; MinWidth = 560; MinHeight = 520;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Background = darkTheme ? new SolidColorBrush(Color.FromRgb(18, 25, 39)) : Brushes.White;
        Foreground = darkTheme ? new SolidColorBrush(Color.FromRgb(233, 240, 252)) : new SolidColorBrush(Color.FromRgb(24, 37, 63));
        FontSize = 14;

        var panel = new DockPanel { Margin = new Thickness(20) };
        Content = panel;
        var bar = new DockPanel { Margin = new Thickness(0, 14, 0, 0) };
        DockPanel.SetDock(bar, Dock.Bottom); panel.Children.Add(bar);
        DockPanel.SetDock(send, Dock.Right); bar.Children.Add(send);
        send.Click += async (_, _) => await Send();
        var attach = new Button { Content = Ui.T("attachDesktop") };
        attach.Click += (_, _) => Attach();
        bar.Children.Add(attach); bar.Children.Add(attMeta); bar.Children.Add(error);

        var sigBorder = new Border {
            BorderBrush = darkTheme ? new SolidColorBrush(Color.FromRgb(45, 58, 82)) : new SolidColorBrush(Color.FromRgb(218, 226, 238)),
            Background = darkTheme ? new SolidColorBrush(Color.FromRgb(24, 34, 52)) : new SolidColorBrush(Color.FromRgb(247, 249, 253)),
            BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(8),
            Padding = new Thickness(12, 8, 12, 8), Margin = new Thickness(0, 10, 0, 0),
        };
        var sigStack = new StackPanel();
        var sigTop = new DockPanel();
        sigTop.Children.Add(new TextBlock { Text = Ui.T("signature"), VerticalAlignment = VerticalAlignment.Center, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 12, 0) });
        sigLang.ItemsSource = sender.IsDirect ? new[] {
            new SigChoice("auto", Ui.T("mySignature")), new SigChoice("none", Ui.T("noSignature")),
        } : new[] {
            new SigChoice("auto", Ui.T("auto")),
            new SigChoice("am", "Հայերեն (AM)"),
            new SigChoice("ru", "Русский (RU)"),
            new SigChoice("en", "English (EN)"),
            new SigChoice("none", Ui.T("noSignature")),
        };
        string defLang = signatureInfo?.Str("accountLang") is { Length: > 0 } al ? al : "auto";
        sigLang.SelectedItem = sigLang.Items.OfType<SigChoice>().FirstOrDefault(s => s.Key == defLang) ?? sigLang.Items[0];
        sigLang.SelectionChanged += (_, _) => UpdateSigPreview();
        sigTop.Children.Add(sigLang);
        sigStack.Children.Add(sigTop);
        sigStack.Children.Add(sigPreview);
        sigBorder.Child = sigStack;
        DockPanel.SetDock(sigBorder, Dock.Bottom);
        panel.Children.Add(sigBorder);

        var top = new StackPanel();
        DockPanel.SetDock(top, Dock.Top); panel.Children.Add(top);
        var senderBar = new DockPanel { Margin = new Thickness(0, 0, 0, 12) };
        var contactsPickBtn = new Button { Content = Ui.T("contactsIcon"), Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        DockPanel.SetDock(contactsPickBtn, Dock.Right);
        contactsPickBtn.Click += (_, _) => OpenContactsPicker(contactsPickBtn);
        senderBar.Children.Add(contactsPickBtn);
        senderBar.Children.Add(new TextBlock { Text = Ui.T("from") + sender.Email, FontWeight = FontWeights.Bold, VerticalAlignment = VerticalAlignment.Center });
        top.Children.Add(senderBar);
        void Row(string label, TextBox field)
        {
            var row = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
            row.Children.Add(new TextBlock { Text = label, VerticalAlignment = VerticalAlignment.Center, Width = 92 });
            row.Children.Add(field); top.Children.Add(row);
        }
        Row(Ui.T("to"), to); Row(Ui.T("copyCc"), cc); Row(Ui.T("subject"), subject);
        top.Children.Add(new ScrollViewer { MaxHeight = 86, Content = files, VerticalScrollBarVisibility = ScrollBarVisibility.Auto });
        panel.Children.Add(body);

        if (original != null) {
            var replyTarget = (original.Items("replyTo").FirstOrDefault() ?? original.Items("from").FirstOrDefault()).Str("address");
            if (isReply) {
                to.Text = replyTarget;
                if (mode == ComposeMode.ReplyAll) {
                    var self = sender.Email.Trim().ToLowerInvariant();
                    var ccList = original.Items("to").Concat(original.Items("cc"))
                        .Select(x => x.Str("address").Trim())
                        .Where(a => a.Length > 0 && !a.Equals(self, StringComparison.OrdinalIgnoreCase) && !a.Equals(replyTarget, StringComparison.OrdinalIgnoreCase))
                        .Distinct(StringComparer.OrdinalIgnoreCase);
                    cc.Text = string.Join(", ", ccList);
                }
            }
            var rawSubj = original.Str("subject");
            string pfx = isReply ? "Re: " : "Fwd: ";
            subject.Text = rawSubj.StartsWith(pfx.Trim(), StringComparison.OrdinalIgnoreCase) ? rawSubj : pfx + rawSubj;
            body.Text = "\n\n—— " + Letter.Name(original.Items("from").FirstOrDefault()) + " ——\n" +
                string.Join("\n", original.Str("text").Split('\n').Select(s => "> " + s));
        }

        UpdateAttachmentSummary();
        UpdateSigPreview();

        var initial = (to.Text, cc.Text, subject.Text, body.Text);
        Loaded += (_, _) => {
            if (Owner != null) {
                foreach (var key in new object[] {
                    typeof(Button), typeof(TextBox), typeof(ComboBox), typeof(ComboBoxItem), typeof(System.Windows.Controls.Primitives.ScrollBar),
                    "Blue", "AppBg", "CardBg", "HeaderBg", "TextBrush", "SubTextBrush", "MutedBrush", "LineBrush", "InputBg",
                    "HoverBrush", "RowHoverBrush", "RowSelectBrush", "AccentBrush", "AccentHoverBrush", "AccentSoftBrush", "ScrollThumbBrush"
                })
                    if (Owner.Resources.Contains(key)) Resources[key] = Owner.Resources[key];
                send.Style = (Style)Resources["Blue"];
            }
            (to.Text == "" ? to : body).Focus();
        };
        Closing += (_, e) => {
            if (sending) { e.Cancel = true; return; }
            if (!sent && (paths.Count > 0 || initial != (to.Text, cc.Text, subject.Text, body.Text)))
                e.Cancel = MessageBox.Show(this, Ui.T("closeWithoutSendingTheMessage"), "Mail Bebest", MessageBoxButton.YesNo) != MessageBoxResult.Yes;
        };
    }

    public Composer(MailApi api, Account sender, JsonNode? original, bool reply)
        : this(api, sender, original, original == null ? ComposeMode.New : (reply ? ComposeMode.Reply : ComposeMode.Forward)) { }

    void OpenContactsPicker(Button anchor)
    {
        var contacts = BlueMailData.BuildContactList(api.Inbox.ReadContacts());
        var menu = new ContextMenu();
        foreach (var c in contacts.Take(30)) {
            var target = c.Email;
            var item = new MenuItem { Header = $"{c.DisplayName}  <{c.Email}>" };
            item.Click += (_, _) => {
                string cur = to.Text.Trim();
                if (cur.Contains(target, StringComparison.OrdinalIgnoreCase)) return;
                to.Text = cur.Length == 0 ? target : cur.TrimEnd(',', ' ') + ", " + target;
                to.Focus();
            };
            menu.Items.Add(item);
        }
        if (menu.Items.Count == 0) {
            menu.Items.Add(new MenuItem { Header = Ui.T("contactsHaveNotLoadedYet"), IsEnabled = false });
        }
        menu.PlacementTarget = anchor;
        menu.IsOpen = true;
    }

    void UpdateSigPreview()
    {
        var chosen = (sigLang.SelectedItem as SigChoice)?.Key ?? "auto";
        if (chosen == "none" || signatureInfo?.Yes("enabled") == false) {
            sigPreview.Text = Ui.T("noSignatureWillBeAdded");
            return;
        }
        if (sender.IsDirect) {
            var personal = api.DirectSignature(sender);
            sigPreview.Text = personal.Length > 0 ? personal : Ui.T("noSignatureSet");
            return;
        }
        var key = chosen == "auto" ? (signatureInfo.Str("effectiveLang") is { Length: > 0 } ef ? ef : "am") : chosen;
        var text = signatureInfo?["previews"]?[key]?.Str("text") ?? "";
        sigPreview.Text = text.Length > 0 ? text : Ui.T("theCompanySignatureWillBeAdded") + key.ToUpperInvariant() + ")";
    }

    void UpdateAttachmentSummary()
    {
        long bytes = 0;
        foreach (var p in paths) { try { bytes += new FileInfo(p).Length; } catch { /* ignore */ } }
        double mb = bytes / 1048576.0;
        attMeta.Text = paths.Count == 0 ? Ui.T("noAttachments") : Ui.T("attachmentCount", paths.Count, mb);
    }

#if DEBUG
    internal void PrepareTest(string attachment, string langKey = "am")
    {
        to.Text = "demo@example.org"; cc.Text = "team@example.org"; subject.Text = "Sample"; body.Text = "Local only";
        sigLang.SelectedItem = sigLang.Items.OfType<SigChoice>().FirstOrDefault(s => s.Key == langKey);
        paths.Add(attachment);
        UpdateAttachmentSummary();
        ContentRendered += async (_, _) => {
            await Send();
            if (!sent) { sent = true; DialogResult = false; }
        };
    }
#endif

    void Attach()
    {
        var dialog = new Microsoft.Win32.OpenFileDialog { Multiselect = true };
        if (dialog.ShowDialog(this) != true) return;
        foreach (string path in dialog.FileNames) {
            if (paths.Contains(path)) continue;
            if (paths.Count == 10) { error.Text = Ui.T("youCanAttachUpTo10"); break; }
            paths.Add(path);
            var chip = new Button {
                Content = Path.GetFileName(path) + "  ×",
                Margin = new Thickness(0, 0, 6, 6), Padding = new Thickness(10, 4, 10, 4),
                Background = Resources.Contains("AccentSoftBrush") ? (Brush)Resources["AccentSoftBrush"] : Brushes.AliceBlue,
                Foreground = Resources.Contains("TextBrush") ? (Brush)Resources["TextBrush"] : Brushes.Black,
                BorderBrush = Resources.Contains("LineBrush") ? (Brush)Resources["LineBrush"] : Brushes.LightGray,
                BorderThickness = new Thickness(1),
            };
            chip.Click += (_, _) => { paths.Remove(path); files.Children.Remove(chip); UpdateAttachmentSummary(); };
            files.Children.Add(chip);
        }
        UpdateAttachmentSummary();
    }

    async Task Send()
    {
        if (sending) return;
        if (new[] { to, subject, body }.Any(t => string.IsNullOrWhiteSpace(t.Text))) {
            error.Text = Ui.T("enterARecipientSubjectAndMessage"); return;
        }
        sending = true; IsEnabled = false; error.Text = Ui.T("sending");
        try {
            var attachments = new List<(string Filename, byte[] Data)>();
            long size = 0;
            foreach (string path in paths) {
                size += new FileInfo(path).Length;
                if (size > 12 * 1024 * 1024) throw new MailError(Ui.T("attachmentsCannotExceed12MbIn"));
                attachments.Add((Path.GetFileName(path), await File.ReadAllBytesAsync(path)));
            }
            var chosenSig = (sigLang.SelectedItem as SigChoice)?.Key ?? "auto";
            await api.SendMailForAccountAsync(
                sender,
                to.Text.Trim(),
                cc.Text.Trim(),
                subject.Text.Trim(),
                body.Text,
                chosenSig,
                replyId,
                referencesHeader,
                attachments,
                signatureInfo
            );
            sent = true;
        } catch (MailError e) { error.Text = e.Message; }
          catch (Exception e) when (e is IOException or UnauthorizedAccessException) { error.Text = Ui.T("couldNotReadTheAttachment"); }
          catch (Exception) { error.Text = Ui.T("checkSentBeforeTryingAgainTo"); }
        finally { sending = false; IsEnabled = true; }
        if (sent) DialogResult = true;
    }
}
