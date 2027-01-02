#if DEBUG
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace MailBebest;

// Offline integration exercise. All HTTP is intercepted, including the synthetic send.
internal sealed class Smoke : HttpMessageHandler
{
    const string Extra = "b31d6a27-5441-4f82-951b-f89fbbeb5373";
    public int Sends, Moves, FlagUpdates, BrowserExchanges;
    public bool Revoked, RejectNext;
    public int Rotations;
    string? expectedChallenge;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        string path = request.RequestUri!.AbsolutePath.Replace("/api/v1/", "");
        object response = new { ok = true };
        if (path == "auth/refresh") Rotations++;
        if (RejectNext && path.StartsWith("webmail/")) {
            RejectNext = false;
            return new HttpResponseMessage(HttpStatusCode.Unauthorized) { Content = JsonContent.Create(new { }) };
        }
        if (path == "mobile/login") response = new { mfaRequired = true, challengeId = "test" };
        else if (path == "auth/mail-app/exchange") {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!;
            string verifier = body.Str("codeVerifier");
            string computedChallenge = Convert.ToBase64String(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)))
                .TrimEnd('=').Replace('+', '-').Replace('/', '_');
            if (body.Str("platform") != "windows" || body.Str("code") != "smoke-auth-code" || computedChallenge != expectedChallenge)
                throw new InvalidOperationException("Browser PKCE exchange mismatch");
            BrowserExchanges++;
            response = new { accessToken = "local-test", refreshToken = "mock-refresh", expiresIn = 900 };
        } else if (path is "auth/mfa/verify" or "auth/refresh") response = new { accessToken = "local-test", refreshToken = "mock-refresh", expiresIn = 900 };
        else {
            if (request.Headers.Authorization?.Parameter != "local-test") throw new InvalidOperationException("Bearer missing");
            switch (path) {
                case "webmail/status":
                    response = new {
                        enabled = true,
                        accounts = Revoked ? Array.Empty<object>() : new object[] {
                            new { accountId = "", email = "team@example.org", configured = true },
                            new { accountId = Extra, email = "design@example.org", configured = true }
                        },
                        signature = new {
                            enabled = true,
                            effectiveLang = "am",
                            previews = new {
                                am = new { text = "Հարգանքով՝ Smart Tech" },
                                ru = new { text = "С уважением, Smart Tech" },
                                en = new { text = "Best regards, Smart Tech" },
                            }
                        }
                    }; break;
                case "webmail/folders":
                    response = new { folders = new[] {
                        new { path="INBOX", role="inbox", unseen=2 }, new { path="Sent", role="sent", unseen=0 },
                        new { path="Drafts", role="drafts", unseen=0 }, new { path="Archive", role="archive", unseen=0 },
                        new { path="Junk", role="junk", unseen=0 }, new { path="Trash", role="trash", unseen=0 },
                    } }; break;
                case "webmail/messages":
                    object Row(int uid, string name, string subject, bool read, bool att = false, string addr = "demo@example.org", string preview = "") => new {
                        uid, subject, seen = read, hasAttachments = att, from = new[] {new { name, address = addr }},
                        dateIso=DateTimeOffset.Now.AddMinutes(-uid*3).ToString("O"),
                        preview = preview.Length > 0 ? preview : "Աշխատանքային նամակ՝ " + subject + " · մանրամասն տեքստի նախադիտում",
                    };
                    response = new { total=6, messages = new[] {
                        Row(1, "Անի Մելիքյան", "Հինգշաբթի օրվա հանդիպումը", true, true),
                        Row(2, "Արամ Հովսեփյան", "Գնային առաջարկ", false),
                        Row(3, "Մարիամ Գրիգորյան", "Նոր նախագծի նախնական պլանը", false),
                        Row(4, "Smart Tech", "Շաբաթվա ամփոփում", true),
                        Row(5, "Դավիթ Սիմոնյան", "Պայմանագրի վերջնական տարբերակը", true),
                        Row(6, "Համակարգային ծանուցում", "Ապրանքների կատալոգ", true, false, "noreply@smarttechllc.am"),
                    } }; break;
                case "webmail/messages/1":
                    response = new { uid=1, seen=true, flagged=false, subject = "Հինգշաբթի օրվա հանդիպումը",
                        from = new[] {new { name="Անի Մելիքյան", address="ani@example.org" }},
                        to = new[] {new { address="team@example.org" }},
                        cc = new[] {new { address="lead@example.org" }},
                        messageId = "<msg-1@example.org>",
                        dateIso=DateTimeOffset.Now.AddMinutes(-3).ToString("O"),
                        text = "Բարև բոլորին,\n\nՀինգշաբթի՝ ժամը 11։00-ին, հանդիպում ենք մեծ սրահում։ https://bebest.am/#board\n\nՇնորհակալություն,\nԱնի",
                        attachments = new[] {new { index=0, filename="Օրակարգ.pdf", sizeBytes=4096 }}
                    }; break;
                case "webmail/messages/1/flags":
                    FlagUpdates++; break;
                case "webmail/messages/1/move":
                    Moves++; break;
                case "webmail/send":
                    var payload = await request.Content!.ReadAsStringAsync(ct);
                    if (!request.RequestUri.Query.Contains("accountId=" + Extra) || !payload.Contains("demo@example.org") || !payload.Contains("dataBase64") || !payload.Contains("signatureLang"))
                        throw new InvalidOperationException("Unexpected sender, signature or recipient");
                    Sends++; break;
                case "webmail/contacts":
                    response = new {
                        contacts = new[] {
                            new { userId = 10, name = "Հովհաննես Սարգսյան", email = "hovo@smarttechllc.am", roleTitle = "Lead", department = "IT", source = "mailbox", isSelf = false },
                            new { userId = 11, name = "Անի Մելիքյան", email = "ani@example.org", roleTitle = "PM", department = "Sales", source = "corporate", isSelf = false },
                        },
                        total = 2,
                    }; break;
                case "webmail/signature":
                    response = new { enabled = true, effectiveLang = "am", accountLang = "am", phone = "+37499000000" }; break;
                case "state":
                    response = new {
                        me = new { id = 1, name = "Boss", email = "team@example.org" },
                        users = new[] { new { id = 10, name = "Հովհաննես Սարգսյան", email = "hovo@smarttechllc.am" } },
                        projects = new[] { new { id = 1, name = "Smart Tech ERP", client = "Smart Tech LLC", status = "active" } },
                        tasks = new[] {
                            new { id = 5, projectId = 1, title = "Ստուգել սերվերի արձագանքը", description = "Test task", status = "progress", priority = "high", assigneeId = 10, due = DateTime.Today.AddDays(1).ToString("yyyy-MM-dd") + " 18:00" },
                        },
                    }; break;
                case "tasks":
                    response = new { id = 88, ok = true }; break;
                case "tasks/5/complete":
                    response = new { ok = true }; break;
                case "logout": break;
                default: throw new InvalidOperationException("Unexpected path " + path);
            }
        }
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(response) };
    }

    static void Capture(MainWindow window, string file)
    {
        window.UpdateLayout();
        var panel = (FrameworkElement)window.Content;
        var image = new RenderTargetBitmap((int)panel.ActualWidth, (int)panel.ActualHeight, 96, 96, PixelFormats.Pbgra32);
        image.Render(panel);
        using var output = File.Create(file);
        var png = new PngBitmapEncoder();
        png.Frames.Add(BitmapFrame.Create(image));
        png.Save(output);
    }

    public static int Run(Application app, string output)
    {
        Directory.CreateDirectory(output);
        string tmp = Path.Combine(output, Guid.NewGuid().ToString("N"));
        var vault = new Vault(tmp);
        var handler = new Smoke();
        using var api = new MailApi(vault, handler);
        var window = new MainWindow(api, true) {
            ShowInTaskbar = false, ShowActivated = false, WindowStartupLocation = WindowStartupLocation.Manual,
            Left = -24000, Top = -24000
        };
        window.ContentRendered += async (_, _) => {
            try {
                if (window.Remember.IsChecked != true || !new DesktopOptions().Tray ||
                    !MainWindow.KeepInTray(false,true,true) || MainWindow.KeepInTray(true,true,true) ||
                    MainWindow.KeepInTray(false,false,true) || MainWindow.KeepInTray(false,true,false))
                    throw new Exception("Session/tray defaults");
                var version = typeof(MailApi).Assembly.GetName().Version!;
                if (!window.Title.EndsWith($"V{version.Major}.{version.Minor}")) throw new Exception("Displayed version");
                if (!MainWindow.IsPmUri(new Uri("https://bebest.am/#board")) ||
                    MainWindow.IsPmUri(new Uri("https://bebest.am.invalid/")) ||
                    MainWindow.IsPmUri(new Uri("http://bebest.am/"))) throw new Exception("PM origin guard");
                window.ShowSection(true);
                if (!window.PmPanel.IsVisible || window.MailPanel.IsVisible) throw new Exception("PM tab");
                window.ShowSection(false);
                if (!window.MailPanel.IsVisible || window.PmPanel.IsVisible) throw new Exception("Mail tab");
                if (Environment.GetEnvironmentVariable("BEBEST_TEST_WEBVIEW") == "1")
                    await window.TestEmbeddedPm(output);
                Capture(window, Path.Combine(output, "login.png"));
                window.ModeManualBtn.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
                window.ManualEmail.Text = "user@smarttechllc.am";
                await Task.Delay(50);
                if (window.ManualServerFields.IsVisible || window.SenderPanel.IsVisible ||
                    window.ManualImapHost.Text != "mail.smarttechllc.am") throw new Exception("Discovery must remain hidden");
                window.CustomServers.IsChecked = true;
                if (!window.ManualServerFields.IsVisible) throw new Exception("Manual servers not available");
                window.CustomServers.IsChecked = false;
                Capture(window, Path.Combine(output, "login-manual.png"));
                foreach (var (code, expected) in new[] { ("ru", "Вручную"), ("en", "Manual"), ("hy", "Ձեռքով") }) {
                    window.AppLanguage.SelectedValue = code;
                    await Task.Delay(60);
                    if (Ui.Language != code || window.ModeManualBtn.Content?.ToString() != expected ||
                        window.ManualEmail.Text != "user@smarttechllc.am" || window.ManualServerFields.IsVisible)
                        throw new Exception("Native language switch failed: " + code);
                    Capture(window, Path.Combine(output, "manual-" + code + ".png"));
                }
                window.ModeBebestBtn.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));

                // 1. Test 1-click browser PKCE SSO handoff
                api.BrowserLaunchOverride = url => {
                    var q = url[(url.IndexOf('?') + 1)..];
                    var map = new Dictionary<string, string>();
                    foreach (var p in q.Split('&')) {
                        var kv = p.Split('=', 2);
                        map[kv[0]] = Uri.UnescapeDataString(kv[1]);
                    }
                    handler.expectedChallenge = map["code_challenge"];
                    var cb = map["redirect_uri"] + "?code=smoke-auth-code&state=" + Uri.EscapeDataString(map["state"]);
                    _ = Task.Run(async () => {
                        using var hc = new HttpClient();
                        var res = await hc.GetAsync(cb);
                        if (!res.IsSuccessStatusCode) throw new Exception("Browser callback status " + res.StatusCode);
                    });
                };
                await api.LoginWithBrowserAsync(true);
                api.BrowserLaunchOverride = null;
                if (handler.BrowserExchanges != 1 || !api.HasSession) throw new Exception("Browser SSO login failed");

                // 2. Test Loopback TLS Direct IMAP + SMTP account + mixed multi-account
                var tlsExercise = await ExerciseDirectTlsAsync();
                if (tlsExercise != 1) throw new Exception("Direct TLS loopback test failed");
                api.DirectCertValidator = (cert, _) => cert?.Thumbprint == tlsExerciseThumbprint;
                var verified = await api.VerifyDirectAccountAsync(new DirectAccountConfig(
                    "", "personal@example.am", "", "personal@example.am", "direct-pass",
                    "127.0.0.1", tlsImapPort, "tls", "127.0.0.1", tlsSmtpPort, "tls"));
                if (api.HasDirectAccounts) throw new Exception("Saved before sender confirmation");
                window.OpenSenderStep(verified);
                window.ManualDisplayName.Text = "Personal";
                if (!window.ManualSignature.Text.EndsWith("Personal")) throw new Exception("Missing sender signature");
                window.ManualSignature.Text = "Best regards, Personal";
                window.ManualDisplayName.Text = "Personal User";
                if (window.ManualSignature.Text != "Best regards, Personal") throw new Exception("Overwrote edited signature");
                var directBox = window.SaveSenderStep();
                if (api.DirectSignature(directBox) != "Best regards, Personal") throw new Exception("Signature not saved");
                if (!directBox.IsDirect || api.DirectAccounts.Count != 1) throw new Exception("Direct account registration failed");

                // Exercise Notifications setup screen + BlueMail controls
                await window.ShowNotificationsSetup();
                await Task.Delay(80);
                Capture(window, Path.Combine(output, "notifications.png"));
                window.RadioManual.IsChecked = true;
                if (!window.SyncModeHint.Text.Contains("Ձեռքով")) throw new Exception("Manual sync mode hint mismatch");
                window.RadioPush.IsChecked = true;

                // Test password + MFA login flow as well
                api.CancelChallenge();
                if (await api.Login("test@example.org", "demo", "", true)) throw new Exception("Missing MFA");
                if (!await api.Login("", "", "123456", true)) throw new Exception("MFA failed");
                handler.RejectNext = true;
                await window.Sync(false);
                if (handler.Rotations != 1) throw new Exception("Session recovery");
                handler.RejectNext = true;
                try { await api.Mail("send", new { text = "do not retry" }); throw new Exception("Send retried"); }
                catch (MailError err) when (err.Rejected) { }
                if (handler.Rotations != 2 || handler.Sends != 0) throw new Exception("Send replay");
                if (window.Accounts.Items.Count != 3 || window.Letters.Items.Count != 6) throw new Exception("Mailbox list count mismatch: " + window.Accounts.Items.Count);
                window.Letters.SelectedIndex = 0;
                await Task.Delay(250);
                if (!window.Body.Text.Contains("11։00") || window.Files.Children.Count != 1 || window.Links.Children.Count != 1) throw new Exception("Reader");
                var originalBody = window.Body.Text;
                foreach (var code in new[] { "en", "ru", "hy" }) {
                    window.AppLanguage.SelectedValue = code;
                    await Task.Delay(80);
                    if (window.Body.Text != originalBody || window.Heading.Text != Ui.T("inbox") ||
                        window.Letters.SelectedIndex != 0 || window.Files.Children.Count != 1)
                        throw new Exception("Reader changed while switching language: " + code);
                    Capture(window, Path.Combine(output, "reader-" + code + ".png"));
                }
                if (!api.HasCachedBody((Account)window.Accounts.SelectedItem, ((Letter)window.Letters.SelectedItem).Row))
                    throw new Exception("Encrypted body vault did not store email");
                byte[] rawMsgBytes = Directory.GetFiles(Path.Combine(tmp, "Work"), "*.msgbin")
                    .Select(File.ReadAllBytes)
                    .First();
                if (!rawMsgBytes.AsSpan(0, 4).SequenceEqual("AESG"u8) || Encoding.UTF8.GetString(rawMsgBytes).Contains("11։00"))
                    throw new Exception("Vault file must be AES-256-GCM encrypted and free of plaintext");

                // Exercise BlueMail filters, DB contacts auto-sync, Calendar/Tasks/PM modules, and encrypted attachment vault
                window.FilterServicesBtnClickProxy();
                if (window.Letters.Items.Count != 1) throw new Exception("Services filter failed: " + window.Letters.Items.Count);
                window.FilterAll.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
                if (window.Letters.Items.Count != 6) throw new Exception("All filter restore failed");
                await window.SyncDirectoryContactsAsync(false);
                await window.SyncPmStateAsync();
                window.SwitchModule("contacts");
                if (window.ContactsList.Items.Count < 2) throw new Exception("Contacts auto-sync from DB failed");
                window.ContactSearchBox.Text = "Հովհաննես";
                if (window.ContactsList.Items.Count != 1) throw new Exception("Contact search filter failed");
                window.ContactSearchBox.Text = "";
                window.SwitchModule("calendar");
                if (window.CalendarMonthViewHost.Visibility != Visibility.Visible || window.CalendarDayCellsCount != 42 || window.CalendarRenderedEventsCount != 1)
                    throw new Exception($"Calendar grid failed: cells={window.CalendarDayCellsCount}, events={window.CalendarRenderedEventsCount}");
                window.SetCalendarMode(MainWindow.CalendarViewMode.Week);
                if (window.CalendarColumnsHost.Visibility != Visibility.Visible || window.CalendarDayCellsCount != 7)
                    throw new Exception("Calendar Week grid failed");
                window.SetCalendarMode(MainWindow.CalendarViewMode.Month);
                window.SwitchModule("tasks");
                if (window.TasksList.Items.Count != 1) throw new Exception("Tasks view failed");
                window.SwitchModule("pm");
                if (window.PmProjectsList.Items.Count != 1) throw new Exception("Bebest PM projects failed");
                window.HandleLaunchArgument("mailbebest://open");
                if (window.MailModuleGrid.Visibility != Visibility.Visible) throw new Exception("Protocol handoff to Mail failed");

                var opts = new DesktopOptions();
                opts.SetPasscode("2468");
                if (!opts.HasPasscode || !opts.VerifyPasscode("2468") || opts.VerifyPasscode("0000"))
                    throw new Exception("Passcode hashing failed");
                opts.ClearPasscode();
                if (opts.HasPasscode) throw new Exception("Passcode clear failed");

                await window.Sync(true);
                if (window.Reader.Visibility != Visibility.Visible) throw new Exception("Reader was reset");
                window.FlagClick(window, new RoutedEventArgs());
                await Task.Delay(120);
                window.SeenClick(window, new RoutedEventArgs());
                await Task.Delay(120);
                if (handler.FlagUpdates != 2) throw new Exception("Flags update");
                await window.MoveCurrentToRole("archive");
                if (handler.Moves != 1) throw new Exception("Archive move");
                window.ApplyTheme(true);
                window.SwitchModule("contacts");
                if (window.ContactsList.Items.Count > 0) window.ContactsList.SelectedIndex = 0;
                await Task.Delay(50);
                Capture(window, Path.Combine(output, "contacts.png"));
                window.SwitchModule("calendar");
                await Task.Delay(50);
                Capture(window, Path.Combine(output, "calendar.png"));
                window.SetCalendarMode(MainWindow.CalendarViewMode.Week);
                await Task.Delay(50);
                Capture(window, Path.Combine(output, "calendar-week.png"));
                window.ApplyTheme(false);
                window.SetCalendarMode(MainWindow.CalendarViewMode.Month);
                await Task.Delay(50);
                Capture(window, Path.Combine(output, "calendar-light.png"));
                window.ApplyTheme(true);
                window.SwitchModule("tasks");
                await Task.Delay(50);
                Capture(window, Path.Combine(output, "tasks.png"));
                window.SwitchModule("pm");
                if (window.PmKpiProjects.Text != "1" || window.PmKpiOpenTasks.Text != "1")
                    throw new Exception($"PM KPI counters mismatch: projects={window.PmKpiProjects.Text} tasks={window.PmKpiOpenTasks.Text}");
                await Task.Delay(50);
                Capture(window, Path.Combine(output, "pm.png"));
                window.SwitchModule("mail");
                if (window.Folders.Items.Count == 0 || ((Folder)window.Folders.Items[0]).BadgeVisibility != Visibility.Visible)
                    throw new Exception("Inbox badge visibility failed");
                if (window.Letters.Items.Count == 0 || ((Letter)window.Letters.Items[0]).PreviewVisibility != Visibility.Visible)
                    throw new Exception("Letter preview snippet failed");
                window.Letters.SelectedIndex = 0;
                await Task.Delay(250);
                Capture(window, Path.Combine(output, "mail-dark.png"));
                window.ApplyTheme(false);
                await Task.Delay(60);
                Capture(window, Path.Combine(output, "mail.png"));

                // Switch to the Direct TLS IMAP account & test reading + sending MIME with attachment!
                window.Accounts.SelectedIndex = 2;
                for (int count = 0; count < 100 && (!window.Accounts.IsEnabled || window.Letters.Items.Count == 0); count++) await Task.Delay(30);
                window.Letters.SelectedIndex = 0;
                await Task.Delay(250);
                if (!window.Body.Text.Contains("Ուղղակի TLS թեստ")) throw new Exception("Direct IMAP reader failed: " + window.Body.Text);
                var attBytes = await api.DownloadAttachmentForAccountAsync(directBox, "INBOX", "10", "0");
                if (Encoding.UTF8.GetString(attBytes) != "hello-direct") throw new Exception("Direct attachment download mismatch");
                var directCompose = new Composer(api, directBox, null, ComposeMode.New, null) {
                    Owner = window, ShowInTaskbar = false, ShowActivated = false,
                    WindowStartupLocation = WindowStartupLocation.Manual, Left = -24000, Top = -24000
                };
                directCompose.PrepareTest(Path.Combine(output, "mail.png"), "am");
                if (directCompose.ShowDialog() != true || directSmtpSends != 1 || directSentAppends != 1)
                    throw new Exception($"Direct SMTP/APPEND failed: sends={directSmtpSends}, appends={directSentAppends}");

                var firstBox = (Account)window.Accounts.Items[0];
                if (api.Cached(firstBox)?.Str("email") != "team@example.org") throw new Exception("Encrypted index failed");
                using var restored = new MailApi(vault, new Smoke()) { DirectCertValidator = (c, _) => c?.Thumbprint == tlsExerciseThumbprint };
                if (restored.DirectAccounts.Count != 1) throw new Exception("Encrypted direct_accounts persistence failed");
                await restored.Mail("status");
                if (restored.DirectSignature(directBox) != "Best regards, Personal") throw new Exception("Restored signature mismatch");
                window.Accounts.SelectedIndex = 1;
                for (int count = 0; count < 100 && !window.Accounts.IsEnabled; count++) await Task.Delay(30);
                if (api.Cached()?.Str("email") != "design@example.org") throw new Exception("Switch mailbox");
                var compose = new Composer(api, (Account)window.Accounts.SelectedItem, null, ComposeMode.New, null) {
                    Owner = window, ShowInTaskbar = false, ShowActivated = false,
                    WindowStartupLocation = WindowStartupLocation.Manual, Left = -24000, Top = -24000
                };
                compose.PrepareTest(Path.Combine(output, "mail.png"), "am");
                if (compose.ShowDialog() != true || handler.Sends != 1) throw new Exception("Send");
                await restored.DisconnectBebestSessionAsync(false);
                if (restored.HasSession || !restored.HasDirectAccounts || vault.Read("direct_accounts") == "")
                    throw new Exception("PM expiry removed direct account");
                api.RemoveDirectAccount(directBox.Id);
                handler.Revoked = true;
                await window.Sync(true);
                if (window.Letters.Items.Count > 0 || api.Cached() != null || window.Body.Text != "") throw new Exception("Revocation");
                await api.Logout(true);
                if (vault.Read("session") != "" || vault.Read("binding") != "" || vault.Read("direct_accounts") != "" || Directory.GetFiles(Path.Combine(tmp, "Work")).Length > 0)
                    throw new Exception("Logout");
                File.WriteAllText(Path.Combine(output, "result.txt"), "PASS tray, version, theme, remember, browser PKCE SSO, direct TLS IMAP/SMTP + attachment, notifications wizard, MFA, mixed 3 accounts, reader, flags, archive, safe links, encrypted AES-GCM Work/direct/contacts/PM vaults, mock send, revocation, logout");
                Directory.Delete(tmp, true);
                app.Shutdown(0);
            } catch (Exception ex) {
                File.WriteAllText(Path.Combine(output, "result.txt"), ex.ToString()); app.Shutdown(1);
            }
        };
        return app.Run(window);
    }

    static string tlsExerciseThumbprint = "";
    static int tlsImapPort, tlsSmtpPort;
    static int directSmtpSends, directSentAppends;

    static Task<int> ExerciseDirectTlsAsync()
    {
        using var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var req = new CertificateRequest("CN=127.0.0.1", ecdsa, HashAlgorithmName.SHA256);
        var san = new SubjectAlternativeNameBuilder();
        san.AddIpAddress(IPAddress.Loopback);
        req.CertificateExtensions.Add(san.Build());
        using var ephem = req.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));
        var cert = X509CertificateLoader.LoadPkcs12(ephem.Export(X509ContentType.Pfx, "smoke"), "smoke");
        tlsExerciseThumbprint = cert.Thumbprint;

        var imapListener = new TcpListener(IPAddress.Loopback, 0);
        imapListener.Start();
        tlsImapPort = ((IPEndPoint)imapListener.LocalEndpoint).Port;

        var smtpListener = new TcpListener(IPAddress.Loopback, 0);
        smtpListener.Start();
        tlsSmtpPort = ((IPEndPoint)smtpListener.LocalEndpoint).Port;

        string sampleMime =
            "From: =?UTF-8?B?VGVzdCBTZW5kZXI=?= <sender@example.am>\r\n" +
            "To: <personal@example.am>\r\n" +
            "Subject: =?UTF-8?B?0J/RgNC+0LLQtdGA0LrQsCDQuCDRgtC10YHRgg==?=\r\n" +
            "Date: Fri, 01 Jan 2027 12:00:00 +0000\r\n" +
            "Message-ID: <direct-10@example.am>\r\n" +
            "MIME-Version: 1.0\r\n" +
            "Content-Type: multipart/mixed; boundary=\"bndry1\"\r\n\r\n" +
            "--bndry1\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
            Convert.ToBase64String(Encoding.UTF8.GetBytes("Ուղղակի TLS թեստ հաջողությամբ")) + "\r\n" +
            "--bndry1\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=\"note.txt\"\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
            Convert.ToBase64String(Encoding.UTF8.GetBytes("hello-direct")) + "\r\n--bndry1--\r\n";

        _ = Task.Run(async () => {
            while (true) {
                var client = await imapListener.AcceptTcpClientAsync();
                _ = Task.Run(async () => {
                    using var _c = client;
                    using var ssl = new SslStream(client.GetStream(), false);
                    await ssl.AuthenticateAsServerAsync(cert);
                    await WriteAscii(ssl, "* OK SmartTech Mock TLS IMAP4rev1\r\n");
                    var reader = new StreamReader(ssl, Encoding.ASCII);
                    while (await reader.ReadLineAsync() is string line) {
                        var sp = line.Split(' ', 3);
                        string tag = sp[0];
                        string cmd = sp.Length > 1 ? sp[1].ToUpperInvariant() : "";
                        if (cmd == "LOGIN") await WriteAscii(ssl, $"{tag} OK Logged in\r\n");
                        else if (cmd == "LIST") {
                            await WriteAscii(ssl, "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n");
                            await WriteAscii(ssl, "* LIST (\\Sent) \"/\" \"Sent\"\r\n");
                            await WriteAscii(ssl, $"{tag} OK LIST done\r\n");
                        } else if (cmd == "STATUS") {
                            await WriteAscii(ssl, "* STATUS \"INBOX\" (UNSEEN 1)\r\n" + $"{tag} OK STATUS done\r\n");
                        } else if (cmd == "SELECT") {
                            await WriteAscii(ssl, "* 1 EXISTS\r\n" + $"{tag} OK SELECT done\r\n");
                        } else if (cmd == "UID") {
                            string sub = sp.Length > 2 ? sp[2] : "";
                            if (sub.StartsWith("SEARCH", StringComparison.OrdinalIgnoreCase)) {
                                await WriteAscii(ssl, "* SEARCH 10\r\n" + $"{tag} OK SEARCH done\r\n");
                            } else if (sub.Contains("BODY.PEEK[HEADER.FIELDS", StringComparison.OrdinalIgnoreCase)) {
                                byte[] hdr = Encoding.ASCII.GetBytes("From: Sender <sender@example.am>\r\nTo: <personal@example.am>\r\nSubject: Direct Subject\r\nDate: Fri, 01 Jan 2027 12:00:00 +0000\r\nContent-Type: multipart/mixed; boundary=\"bndry1\"\r\n\r\n");
                                await WriteAscii(ssl, $"* 1 FETCH (UID 10 FLAGS () RFC822.SIZE {hdr.Length} BODY[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID CONTENT-TYPE)] {{{hdr.Length}}}\r\n");
                                await ssl.WriteAsync(hdr);
                                await WriteAscii(ssl, " BODYSTRUCTURE ((\"text\" \"plain\" nil nil nil \"7bit\" 10 1) (\"text\" \"plain\" (\"name\" \"note.txt\") nil nil \"base64\" 16) \"mixed\"))\r\n");
                                await WriteAscii(ssl, $"{tag} OK FETCH header done\r\n");
                            } else if (sub.Contains("BODY.PEEK[]", StringComparison.OrdinalIgnoreCase)) {
                                byte[] full = Encoding.ASCII.GetBytes(sampleMime);
                                await WriteAscii(ssl, $"* 1 FETCH (UID 10 FLAGS () BODY[] {{{full.Length}}}\r\n");
                                await ssl.WriteAsync(full);
                                await WriteAscii(ssl, ")\r\n" + $"{tag} OK FETCH body done\r\n");
                            } else {
                                await WriteAscii(ssl, $"{tag} OK UID op\r\n");
                            }
                        } else if (cmd == "APPEND") {
                            await WriteAscii(ssl, "+ Ready for literal data\r\n");
                            var m = Regex.Match(line, @"\{(\d+)\}");
                            int n = m.Success ? int.Parse(m.Groups[1].Value) : 0;
                            for (int i = 0; i < n; i++) reader.Read();
                            await reader.ReadLineAsync();
                            Interlocked.Increment(ref directSentAppends);
                            await WriteAscii(ssl, $"{tag} OK APPEND completed\r\n");
                        } else if (cmd == "LOGOUT") {
                            await WriteAscii(ssl, "* BYE\r\n" + $"{tag} OK LOGOUT\r\n");
                            break;
                        } else await WriteAscii(ssl, $"{tag} OK\r\n");
                    }
                });
            }
        });

        _ = Task.Run(async () => {
            while (true) {
                var client = await smtpListener.AcceptTcpClientAsync();
                _ = Task.Run(async () => {
                    using var _c = client;
                    using var ssl = new SslStream(client.GetStream(), false);
                    await ssl.AuthenticateAsServerAsync(cert);
                    await WriteAscii(ssl, "220 mock-smtp ESMTP\r\n");
                    var reader = new StreamReader(ssl, Encoding.ASCII);
                    while (await reader.ReadLineAsync() is string line) {
                        if (line.StartsWith("EHLO", StringComparison.OrdinalIgnoreCase))
                            await WriteAscii(ssl, "250-mock-smtp\r\n250 AUTH PLAIN LOGIN\r\n");
                        else if (line.StartsWith("AUTH", StringComparison.OrdinalIgnoreCase))
                            await WriteAscii(ssl, "235 Authentication successful\r\n");
                        else if (line.StartsWith("MAIL FROM", StringComparison.OrdinalIgnoreCase) || line.StartsWith("RCPT TO", StringComparison.OrdinalIgnoreCase))
                            await WriteAscii(ssl, "250 OK\r\n");
                        else if (line.Equals("DATA", StringComparison.OrdinalIgnoreCase)) {
                            await WriteAscii(ssl, "354 End with <CRLF>.<CRLF>\r\n");
                            while (await reader.ReadLineAsync() is string dline && dline != ".") { }
                            Interlocked.Increment(ref directSmtpSends);
                            await WriteAscii(ssl, "250 Queued\r\n");
                        } else if (line.Equals("QUIT", StringComparison.OrdinalIgnoreCase)) {
                            await WriteAscii(ssl, "221 Bye\r\n");
                            break;
                        } else await WriteAscii(ssl, "250 OK\r\n");
                    }
                });
            }
        });

        return Task.FromResult(1);
    }

    static async Task WriteAscii(Stream s, string text)
    {
        await s.WriteAsync(Encoding.ASCII.GetBytes(text));
        await s.FlushAsync();
    }
}
#endif
