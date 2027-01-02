using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace MailBebest;

internal sealed class MailError(string message, bool expired = false, bool rejected = false) : Exception(message)
{
    public bool Rejected { get; } = rejected;
    public bool Expired { get; } = expired;
}

internal static class Fields
{
    public static string Str(this JsonNode? obj, string key) => obj?[key]?.ToString() ?? "";
    public static bool Yes(this JsonNode? obj, string key) => obj?[key]?.GetValue<bool>() == true;
    public static JsonArray Items(this JsonNode? obj, string key) => obj?[key] as JsonArray ?? [];
}

internal sealed class MailApi : IDisposable
{
    readonly HttpClient client;
    readonly SemaphoreSlim rotation = new(1);
    readonly Vault vault;
    readonly List<DirectAccountConfig> directAccounts = [];
    readonly HashSet<string> savedDirect = [];
    LocalInbox? localInbox;
    string access = "", refresh = "", challenge = "";
    DateTime renew;
    bool remember;
    bool SaveCache => remember || savedDirect.Count > 0;
    public bool CanCache(Account box) => box.IsDirect ? savedDirect.Contains(box.Id) : remember;
    int generation;
    public bool HasSession => refresh != "" || access != "";
    public bool HasDirectAccounts => directAccounts.Count > 0;
    public bool HasAnyAccount => HasSession || HasDirectAccounts;
    public IReadOnlyList<DirectAccountConfig> DirectAccounts => directAccounts;
    public bool NeedsCode => challenge != "";
    public LocalInbox Inbox => localInbox ??= EnsureInbox();
    public string WebOrigin { get; set; } = "https://bebest.am";
#if DEBUG
    internal Func<X509Certificate2?, SslPolicyErrors, bool>? DirectCertValidator { get; set; }
    internal Action<string>? BrowserLaunchOverride { get; set; }
#endif

    public MailApi(Vault vault, HttpMessageHandler? handler = null)
    {
        this.vault = vault;
        client = new(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) {
            BaseAddress = new Uri("https://bebest.am/api/v1/"), Timeout = TimeSpan.FromSeconds(45),
            MaxResponseContentBufferSize = 32 * 1024 * 1024
        };
        var version = typeof(MailApi).Assembly.GetName().Version!;
        client.DefaultRequestHeaders.UserAgent.ParseAdd($"MailBebest/{version.Major}.{version.Minor} (Windows)");
        client.DefaultRequestHeaders.Add("X-Requested-With", "fetch");
        refresh = vault.Read("session");
        LoadDirectAccounts();
        remember = refresh.Length > 0;
    }

    void LoadDirectAccounts()
    {
        directAccounts.Clear(); savedDirect.Clear();
        string raw = vault.Read("direct_accounts");
        if (string.IsNullOrWhiteSpace(raw)) return;
        try {
            var parsed = JsonSerializer.Deserialize<List<DirectAccountConfig>>(raw);
            if (parsed != null) directAccounts.AddRange(parsed.Where(x => !string.IsNullOrWhiteSpace(x.Email) && !string.IsNullOrWhiteSpace(x.ImapHost)));
            foreach (var item in directAccounts) savedDirect.Add(item.Id);
        } catch { /* ignore corrupted direct cache */ }
    }

    void SaveDirectAccounts()
    {
        vault.Write("direct_accounts", JsonSerializer.Serialize(directAccounts.Where(a => savedDirect.Contains(a.Id))));
        if (savedDirect.Count > 0 && !Guid.TryParse(vault.Read("binding"), out _))
            vault.Write("binding", Guid.NewGuid().ToString("N"));
    }

    LocalInbox EnsureInbox()
    {
        Guid binding;
        var raw = vault.Read("binding");
        if (!Guid.TryParse(raw, out binding) || binding == Guid.Empty) {
            binding = Guid.NewGuid();
            if (SaveCache) vault.Write("binding", binding.ToString("N"));
        }
        return new LocalInbox(vault, binding);
    }

    async Task<byte[]> Request(string path, object? payload, string token, HttpMethod? methodOverride = null)
    {
        if (!Uri.TryCreate(path, UriKind.Relative, out _) || path.StartsWith('/') || path.Contains(".."))
            throw new MailError(Ui.T("invalidAddress"));
        var method = methodOverride ?? (payload == null ? HttpMethod.Get : HttpMethod.Post);
        using var req = new HttpRequestMessage(method, path);
        if (payload != null) req.Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
        if (token != "") req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        using var res = await client.SendAsync(req);
        var bytes = await res.Content.ReadAsByteArrayAsync();
        if (res.IsSuccessStatusCode) return bytes;
        JsonNode? err = null;
        try { err = JsonNode.Parse(bytes); } catch (JsonException) { }
        var code = err.Str("code");
        if (code == "MAIL_AUTH_FAILED") throw new MailError(Ui.T("contactYourAdministratorToReconnectYour"));
        if (path == "webmail/status" && res.StatusCode == HttpStatusCode.Forbidden)
            throw new MailError(Ui.T("mailAccessIsRestrictedContactYour"), true);
        if (res.StatusCode == HttpStatusCode.Unauthorized && token != "")
            throw new MailError(Ui.T("refreshingYourSessionTryAgain"), rejected: true);
        if (res.StatusCode == HttpStatusCode.Unauthorized && path == "auth/refresh")
            throw new MailError(Ui.T("signInAgain"), true);
        if (code is "MFA_SETUP_REQUIRED" or "MUST_CHANGE_PASSWORD")
            throw new MailError(Ui.T("finishSettingUpYourAccountIn"), true);
        throw new MailError(err.Str("error") is {Length: >0 and <320} message ? message : Ui.T("serverError0", (int)res.StatusCode));
    }

    static JsonNode Parse(byte[] bytes) => JsonNode.Parse(bytes) ?? throw new MailError(Ui.T("noResponseFromTheServer"));

    public void CancelChallenge() => challenge = "";
    public async Task<bool> Login(string email, string password, string code, bool save)
    {
        var result = NeedsCode
            ? Parse(await Request("auth/mfa/verify", new { challengeId = challenge, code }, ""))
            : Parse(await Request("mobile/login", new { email, password }, ""));
        if (result.Yes("mfaRequired")) { challenge = result.Str("challengeId"); return false; }
        challenge = "";
        if (result.Yes("mfaSetupRequired") || result["user"].Yes("mustChangePassword"))
            throw new MailError(Ui.T("finishSettingUpYourAccountIn"), true);
        remember = save;
        SetSession(result);
        return true;
    }

    public async Task LoginWithBrowserAsync(bool save, Action<string>? onBrowserOpened = null, CancellationToken ct = default)
    {
        static string Base64Url(byte[] bytes) =>
            Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

        string verifier = Base64Url(RandomNumberGenerator.GetBytes(48));
        string challengeS256 = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));
        string expectedState = Base64Url(RandomNumberGenerator.GetBytes(24));

        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start(4);
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        string redirectUri = $"http://127.0.0.1:{port}/callback";
        string authUrl = WebOrigin.TrimEnd('/') + "/#mail-app-auth?"
            + "platform=windows"
            + "&redirect_uri=" + Uri.EscapeDataString(redirectUri)
            + "&code_challenge=" + Uri.EscapeDataString(challengeS256)
            + "&code_challenge_method=S256"
            + "&state=" + Uri.EscapeDataString(expectedState);

        try {
#if DEBUG
            if (BrowserLaunchOverride != null) BrowserLaunchOverride(authUrl);
            else
#endif
            if (onBrowserOpened != null) onBrowserOpened(authUrl);
            else Process.Start(new ProcessStartInfo(authUrl) { UseShellExecute = true });

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromMinutes(3));

            string authCode = "";
            while (authCode == "") {
                using var sock = await listener.AcceptTcpClientAsync(timeoutCts.Token);
                using var stream = sock.GetStream();
                var buf = new byte[4096];
                int n = await stream.ReadAsync(buf, timeoutCts.Token);
                string reqText = Encoding.ASCII.GetString(buf, 0, Math.Max(0, n));
                string firstLine = reqText.Split('\n')[0].Trim();
                string[] parts = firstLine.Split(' ');
                if (parts.Length < 2) continue;
                var reqUri = new Uri("http://127.0.0.1" + parts[1]);
                if (!reqUri.AbsolutePath.Equals("/callback", StringComparison.Ordinal)) {
                    byte[] notFound = Encoding.UTF8.GetBytes("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                    await stream.WriteAsync(notFound, timeoutCts.Token);
                    continue;
                }
                var qp = ParseQueryString(reqUri.Query);
                string returnedState = qp.GetValueOrDefault("state", "");
                string returnedCode = qp.GetValueOrDefault("code", "");
                bool valid = returnedCode.Length > 0 && CryptographicOperations.FixedTimeEquals(
                    Encoding.UTF8.GetBytes(returnedState), Encoding.UTF8.GetBytes(expectedState));

                string html = valid
                    ? "<!doctype html><meta charset=utf-8><title>Mail Bebest</title><body style='font-family:Segoe UI,sans-serif;text-align:center;padding:48px;background:#f5f7fb;color:#18253f'><h2>&#x2705; " + Ui.T("loginConfirmed") + "</h2><p>" + Ui.T("closeBrowser") + "</p></body>"
                    : "<!doctype html><meta charset=utf-8><title>Mail Bebest</title><body style='font-family:Segoe UI,sans-serif;text-align:center;padding:48px;background:#f5f7fb;color:#b91c1c'><h2>&#x274C; " + Ui.T("loginFailed") + "</h2><p>" + Ui.T("retryInApp") + "</p></body>";
                byte[] htmlBytes = Encoding.UTF8.GetBytes(html);
                string hdr = $"HTTP/1.1 {(valid ? "200 OK" : "400 Bad Request")}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {htmlBytes.Length}\r\nConnection: close\r\n\r\n";
                await stream.WriteAsync(Encoding.ASCII.GetBytes(hdr), timeoutCts.Token);
                await stream.WriteAsync(htmlBytes, timeoutCts.Token);
                await stream.FlushAsync(timeoutCts.Token);
                if (!valid) throw new MailError(Ui.T("invalidConfirmationFromBebestAm"));
                authCode = returnedCode;
            }

            var exchanged = Parse(await Request("auth/mail-app/exchange", new {
                platform = "windows",
                code = authCode,
                redirectUri,
                codeVerifier = verifier,
            }, ""));
            remember = save;
            SetSession(exchanged);
        } finally {
            listener.Stop();
        }
    }

    static Dictionary<string, string> ParseQueryString(string query)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        string q = (query ?? "").TrimStart('?');
        foreach (var pair in q.Split('&', StringSplitOptions.RemoveEmptyEntries)) {
            int eq = pair.IndexOf('=');
            string k = Uri.UnescapeDataString((eq >= 0 ? pair[..eq] : pair).Replace('+', ' '));
            string v = eq >= 0 ? Uri.UnescapeDataString(pair[(eq + 1)..].Replace('+', ' ')) : "";
            map[k] = v;
        }
        return map;
    }

    public async Task<DirectAccountConfig> VerifyDirectAccountAsync(DirectAccountConfig input, CancellationToken ct = default)
    {
        string email = (input.Email ?? "").Trim().ToLowerInvariant();
        if (!email.Contains('@')) throw new MailError(Ui.T("enterAValidEmailAddress"));
        if (string.IsNullOrEmpty(input.Password)) throw new MailError(Ui.T("enterYourEmailPassword"));
        var cfg = input with {
            Id = string.IsNullOrWhiteSpace(input.Id) ? "direct:" + Guid.NewGuid().ToString("N")[..12] : input.Id,
            Email = email,
            Username = string.IsNullOrWhiteSpace(input.Username) ? email : input.Username.Trim(),
            ImapHost = input.ImapHost.Trim(),
            SmtpHost = input.SmtpHost.Trim(),
        };

#if DEBUG
        var certVal = DirectCertValidator;
#else
        Func<X509Certificate2?, SslPolicyErrors, bool>? certVal = null;
#endif
        await using (var imap = new DirectImapSession(cfg, certVal)) {
            await imap.ConnectAsync(ct);
            await imap.ListFoldersAsync(ct);
        }
        await DirectSmtpClient.VerifyLoginAsync(cfg, certVal, ct);

        var existing = directAccounts.FirstOrDefault(a => a.Email.Equals(cfg.Email, StringComparison.OrdinalIgnoreCase));
        return existing == null ? cfg : cfg with { Id = existing.Id, DisplayName = existing.DisplayName, Signature = existing.Signature };
    }

    public Account SaveSender(DirectAccountConfig cfg, bool save)
    {
        if (string.IsNullOrWhiteSpace(cfg.DisplayName) || cfg.DisplayName.Length > 100 || cfg.DisplayName.Any(char.IsControl))
            throw new MailError(Ui.T("enterTheSenderName"));
        int idx = directAccounts.FindIndex(a => a.Id == cfg.Id);
        var previous = idx < 0 ? null : directAccounts[idx];
        if (idx >= 0) directAccounts[idx] = cfg; else directAccounts.Add(cfg);
        bool wasSaved = savedDirect.Contains(cfg.Id);
        if (save) savedDirect.Add(cfg.Id); else savedDirect.Remove(cfg.Id);
        try {
            if (save || wasSaved) SaveDirectAccounts();
        } catch {
            if (previous == null) directAccounts.Remove(cfg); else directAccounts[idx] = previous;
            if (wasSaved) savedDirect.Add(cfg.Id); else savedDirect.Remove(cfg.Id);
            throw;
        }
        return new Account(cfg.Id, cfg.Email, IsDirect: true);
    }

    public string DirectSignature(Account box) => RequireDirectConfig(box).Signature ?? "";

    public void RemoveDirectAccount(string accountId)
    {
        int removed = directAccounts.RemoveAll(a => a.Id == accountId);
        if (removed > 0 && savedDirect.Remove(accountId)) SaveDirectAccounts();
    }

    public IEnumerable<Account> GetDirectAccountModels() =>
        directAccounts.Select(a => new Account(a.Id, a.Email, IsDirect: true));

    DirectAccountConfig RequireDirectConfig(Account box) =>
        directAccounts.FirstOrDefault(a => a.Id == box.Id || (!box.IsDirect ? false : a.Email.Equals(box.Email, StringComparison.OrdinalIgnoreCase)))
        ?? throw new MailError(Ui.T("thisMailboxWasRemovedOrIs"));

    public async Task<JsonNode> LoadFoldersAsync(Account box, CancellationToken ct = default)
    {
        if (!box.IsDirect) return await Mail(box.Url("folders", "refresh=1"));
        var cfg = RequireDirectConfig(box);
#if DEBUG
        await using var imap = new DirectImapSession(cfg, DirectCertValidator);
#else
        await using var imap = new DirectImapSession(cfg);
#endif
        await imap.ConnectAsync(ct);
        return await imap.ListFoldersAsync(ct);
    }

    public async Task<JsonNode> LoadMessagesAsync(Account box, string mailbox, int page, int pageSize, string query, CancellationToken ct = default)
    {
        if (!box.IsDirect) {
            return await Mail(box.Url("messages", $"mailbox={Uri.EscapeDataString(mailbox)}&page={page}&pageSize={pageSize}&q={Uri.EscapeDataString(query)}&refresh=1"));
        }
        var cfg = RequireDirectConfig(box);
#if DEBUG
        await using var imap = new DirectImapSession(cfg, DirectCertValidator);
#else
        await using var imap = new DirectImapSession(cfg);
#endif
        await imap.ConnectAsync(ct);
        return await imap.ListMessagesAsync(mailbox, page, pageSize, query, ct);
    }

    public async Task<JsonNode> LoadMessageDetailAsync(Account box, string mailbox, string uidStr, bool markSeen, CancellationToken ct = default)
    {
        if (!box.IsDirect) {
            return await Mail(box.Url("messages/" + uidStr, "mailbox=" + Uri.EscapeDataString(mailbox) + "&markSeen=" + (markSeen ? "1" : "0")));
        }
        if (!long.TryParse(uidStr, out long uid)) throw new MailError(Ui.T("invalidMessageId"));
        var cfg = RequireDirectConfig(box);
#if DEBUG
        await using var imap = new DirectImapSession(cfg, DirectCertValidator);
#else
        await using var imap = new DirectImapSession(cfg);
#endif
        await imap.ConnectAsync(ct);
        var (detail, _) = await imap.FetchMessageAsync(mailbox, uid, markSeen, ct);
        return detail;
    }

    public async Task<byte[]> DownloadAttachmentForAccountAsync(Account box, string mailbox, string uidStr, string attIndexStr, CancellationToken ct = default)
    {
        if (CanCache(box) && Inbox.ReadAttachment(box, mailbox, uidStr, attIndexStr) is byte[] cachedBytes)
            return cachedBytes;
        byte[] data;
        if (!box.IsDirect) {
            data = await Download(box.Url("messages/" + uidStr + "/attachments/" + attIndexStr + "/download", "mailbox=" + Uri.EscapeDataString(mailbox)));
        } else {
            if (!long.TryParse(uidStr, out long uid) || !int.TryParse(attIndexStr, out int idx)) throw new MailError(Ui.T("invalidAttachmentData"));
            var cfg = RequireDirectConfig(box);
#if DEBUG
            await using var imap = new DirectImapSession(cfg, DirectCertValidator);
#else
            await using var imap = new DirectImapSession(cfg);
#endif
            await imap.ConnectAsync(ct);
            data = await imap.DownloadAttachmentAsync(mailbox, uid, idx, ct);
        }
        if (CanCache(box)) Inbox.SaveAttachment(box, mailbox, uidStr, attIndexStr, data);
        return data;
    }

    public async Task SetFlagsForAccountAsync(Account box, string mailbox, string uidStr, bool? seen, bool? flagged, CancellationToken ct = default)
    {
        if (!box.IsDirect) {
            if (seen.HasValue) await Mail(box.Url("messages/" + uidStr + "/flags"), new { mailbox, seen = seen.Value });
            if (flagged.HasValue) await Mail(box.Url("messages/" + uidStr + "/flags"), new { mailbox, flagged = flagged.Value });
            return;
        }
        if (!long.TryParse(uidStr, out long uid)) throw new MailError(Ui.T("invalidMessageId"));
        var cfg = RequireDirectConfig(box);
#if DEBUG
        await using var imap = new DirectImapSession(cfg, DirectCertValidator);
#else
        await using var imap = new DirectImapSession(cfg);
#endif
        await imap.ConnectAsync(ct);
        await imap.SetFlagsAsync(mailbox, uid, seen, flagged, ct);
    }

    public async Task MoveOrDeleteForAccountAsync(Account box, string mailbox, string uidStr, string targetMailbox, bool deletePermanent, CancellationToken ct = default)
    {
        if (!box.IsDirect) {
            if (deletePermanent) await Mail(box.Url("messages/" + uidStr + "/move"), new { mailbox, deletePermanent = true });
            else await Mail(box.Url("messages/" + uidStr + "/move"), new { mailbox, targetMailbox });
            return;
        }
        if (!long.TryParse(uidStr, out long uid)) throw new MailError(Ui.T("invalidMessageId"));
        var cfg = RequireDirectConfig(box);
#if DEBUG
        await using var imap = new DirectImapSession(cfg, DirectCertValidator);
#else
        await using var imap = new DirectImapSession(cfg);
#endif
        await imap.ConnectAsync(ct);
        await imap.MoveOrDeleteAsync(mailbox, uid, targetMailbox, deletePermanent, ct);
    }

    public async Task SendMailForAccountAsync(
        Account sender,
        string toCsv,
        string ccCsv,
        string subject,
        string textBody,
        string signatureLang,
        string inReplyTo,
        string references,
        List<(string Filename, byte[] Data)> attachments,
        JsonNode? signatureInfo,
        CancellationToken ct = default)
    {
        if (!sender.IsDirect) {
            var status = await Mail("status");
            if (!status.Yes("enabled") || !status.Items("accounts").Any(a => a.Str("accountId") == sender.Id && a.Str("email") == sender.Email))
                throw new MailError(Ui.T("mailboxChangedRefreshTheList"));
            var payloadAtts = attachments.Select(a => (object)new { filename = a.Filename, dataBase64 = Convert.ToBase64String(a.Data) }).ToList();
            await Mail(sender.Url("send"), new {
                to = toCsv, cc = ccCsv, subject, text = textBody,
                signatureLang, inReplyTo, references, attachments = payloadAtts
            });
            return;
        }
        var cfg = RequireDirectConfig(sender);
        string finalBody = textBody;
        if (signatureLang != "none" && !string.IsNullOrWhiteSpace(cfg.Signature))
            finalBody += "\n\n" + cfg.Signature;
#if DEBUG
        var certVal = DirectCertValidator;
#else
        Func<X509Certificate2?, SslPolicyErrors, bool>? certVal = null;
#endif
        byte[] rawMime = await DirectSmtpClient.SendAsync(cfg, toCsv, ccCsv, subject, finalBody, attachments, inReplyTo, references, certVal, ct);
        try {
            await using var imap = new DirectImapSession(cfg, certVal);
            await imap.ConnectAsync(ct);
            await imap.TryAppendSentAsync(rawMime, ct);
        } catch { /* best-effort Sent copy */ }
    }

    void SetSession(JsonNode result)
    {
        if (result.Str("accessToken") == "") throw new MailError(Ui.T("signInNotConfirmed"), true);
        access = result.Str("accessToken");
        refresh = result.Str("refreshToken");
        renew = DateTime.UtcNow.AddSeconds(Math.Max(5, (result["expiresIn"]?.GetValue<int>() ?? 600) - 60));
        if (remember && refresh.Length > 0) {
            vault.Write("session", refresh);
            if (!Guid.TryParse(vault.Read("binding"), out _))
                vault.Write("binding", Guid.NewGuid().ToString("N"));
        } else {
            vault.Remove("session");
            vault.Remove("binding");
        }
    }

    async Task<string> Access()
    {
        int id = generation;
        await rotation.WaitAsync();
        try {
            if (id != generation) throw new OperationCanceledException();
            if (access == "" || DateTime.UtcNow >= renew) {
                if (refresh == "") throw new MailError(Ui.T("signInAgain"), true);
                var renewed = Parse(await Request("auth/refresh", new { refreshToken = refresh }, ""));
                if (id != generation) throw new OperationCanceledException();
                SetSession(renewed);
            }
            return access;
        } finally { rotation.Release(); }
    }

    async Task<byte[]> AuthorizedRoot(string path, object? body, HttpMethod? method = null)
    {
        int id = generation;
        string token = await Access();
        try { return await Request(path, body, token, method); }
        catch (MailError err) when (err.Rejected && id == generation) {
            if (token == access) renew = DateTime.MinValue;
            var fresh = await Access();
            if (body != null) throw;
            return await Request(path, null, fresh, method);
        }
    }

    async Task<byte[]> Authorized(string path, object? body, HttpMethod? method = null) =>
        await AuthorizedRoot("webmail/" + path, body, method);

    public async Task<JsonNode> Mail(string path, object? body = null) => Parse(await Authorized(path, body));
    public async Task<JsonNode> PutMailAsync(string path, object body) => Parse(await Authorized(path, body, HttpMethod.Put));
    public async Task<JsonNode> LoadContactsAsync() => Parse(await Authorized("contacts", null));
    public async Task<JsonNode> LoadPmStateAsync() => Parse(await AuthorizedRoot("state", null));
    public async Task<JsonNode> CreatePmTaskAsync(long projectId, string title, string description, string priority = "medium", long? assigneeId = null, string? due = null) =>
        Parse(await AuthorizedRoot("tasks", new {
            projectId,
            title,
            description,
            priority,
            assigneeId,
            due,
        }, HttpMethod.Post));
    public async Task<JsonNode> CompletePmTaskAsync(long taskId) =>
        Parse(await AuthorizedRoot($"tasks/{taskId}/complete", new { }, HttpMethod.Post));
    public async Task<JsonNode> UpdateSignatureAsync(string signatureLang, string signaturePhone) =>
        await PutMailAsync("signature", new { signatureLang, signaturePhone });

    public Task<byte[]> Download(string path) => Authorized(path, null);

    public void RestrictMailboxes(IEnumerable<Account> allowed)
    {
        if (!SaveCache) return;
        Inbox.RestrictTo(allowed.Where(CanCache));
    }

    public void Cache(Account box, JsonNode list, string mailbox = "INBOX")
    {
        vault.Remove("inbox"); // Retire legacy plaintext-keyed cache cleanly.
        if (CanCache(box)) {
            Inbox.Save(box, list, mailbox);
            Inbox.MergeCorrespondents(box, list);
        }
    }

    public void SelectCachedAccount(Account box)
    {
        if (CanCache(box)) Inbox.Select(box);
    }

    public JsonNode? Cached(Account? preferred = null, string mailbox = "INBOX")
    {
        if (!SaveCache || (preferred != null && !CanCache(preferred))) return null;
        if (preferred != null) {
            if (!mailbox.Equals("INBOX", StringComparison.OrdinalIgnoreCase)) {
                var fs = Inbox.FolderSnapshot(preferred, mailbox);
                return fs == null ? null : new JsonObject { ["email"] = preferred.Email, ["list"] = fs.DeepClone() };
            }
            return Inbox.Snapshot(preferred);
        }
        return Inbox.Current;
    }

    public bool HasCachedBody(Account box, JsonNode item) => CanCache(box) && Inbox.HasBody(box, item);
    public void CacheBody(Account box, JsonNode item, JsonNode mail) { if (CanCache(box)) Inbox.SaveBody(box, item, mail); }
    public JsonNode? CachedBody(Account box, JsonNode item) => CanCache(box) ? Inbox.ReadBody(box, item) : null;

    public void ForgetInbox()
    {
        localInbox?.Clear();
        vault.Remove("inbox");
    }

    public async Task Logout(bool notify)
    {
        var token = access;
        generation++;
        access = refresh = challenge = "";
        remember = false;
        directAccounts.Clear(); savedDirect.Clear();
        client.CancelPendingRequests();
        vault.Remove("session");
        vault.Remove("binding");
        vault.Remove("direct_accounts");
        ForgetInbox();
        localInbox = null;
        if (notify && token != "") {
            try { await Request("logout", new {}, token); }
            catch (Exception e) when (e is MailError or HttpRequestException or OperationCanceledException) { }
        }
    }

    public async Task DisconnectBebestSessionAsync(bool notify)
    {
        var token = access;
        generation++;
        access = refresh = challenge = "";
        remember = false;
        vault.Remove("session");
        ForgetInbox();
        if (notify && token != "") {
            try { await Request("logout", new {}, token); }
            catch (Exception e) when (e is MailError or HttpRequestException or OperationCanceledException) { }
        }
    }
    public void Dispose() => client.Dispose();
}