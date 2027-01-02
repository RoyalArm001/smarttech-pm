using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MailBebest;

internal sealed record DirectAccountConfig(
    string Id,
    string Email,
    string DisplayName,
    string Username,
    string Password,
    string ImapHost,
    int ImapPort,
    string ImapSecurity,
    string SmtpHost,
    int SmtpPort,
    string SmtpSecurity,
    string Signature = ""
);

internal sealed record DiscoveredMailSettings(
    string ProviderName,
    string ImapHost,
    int ImapPort,
    string ImapSecurity,
    string SmtpHost,
    int SmtpPort,
    string SmtpSecurity,
    bool Probed
);

internal static partial class MailAutoDiscover
{
    static readonly Dictionary<string, (string Name, string ImapHost, int ImapPort, string ImapSec, string SmtpHost, int SmtpPort, string SmtpSec)> Known = new(StringComparer.OrdinalIgnoreCase)
    {
        ["smarttechllc.am"] = ("Smart Tech Corporate Mail", "mail.smarttechllc.am", 993, "tls", "mail.smarttechllc.am", 465, "tls"),
        ["bebest.am"] = ("Smart Tech Corporate Mail", "mail.smarttechllc.am", 993, "tls", "mail.smarttechllc.am", 465, "tls"),
        ["gmail.com"] = ("Gmail", "imap.gmail.com", 993, "tls", "smtp.gmail.com", 465, "tls"),
        ["googlemail.com"] = ("Gmail", "imap.gmail.com", 993, "tls", "smtp.gmail.com", 465, "tls"),
        ["yandex.ru"] = ("Yandex Mail", "imap.yandex.com", 993, "tls", "smtp.yandex.com", 465, "tls"),
        ["yandex.com"] = ("Yandex Mail", "imap.yandex.com", 993, "tls", "smtp.yandex.com", 465, "tls"),
        ["ya.ru"] = ("Yandex Mail", "imap.yandex.com", 993, "tls", "smtp.yandex.com", 465, "tls"),
        ["mail.ru"] = ("Mail.ru", "imap.mail.ru", 993, "tls", "smtp.mail.ru", 465, "tls"),
        ["bk.ru"] = ("Mail.ru", "imap.mail.ru", 993, "tls", "smtp.mail.ru", 465, "tls"),
        ["inbox.ru"] = ("Mail.ru", "imap.mail.ru", 993, "tls", "smtp.mail.ru", 465, "tls"),
        ["list.ru"] = ("Mail.ru", "imap.mail.ru", 993, "tls", "smtp.mail.ru", 465, "tls"),
        ["outlook.com"] = ("Microsoft Outlook", "outlook.office365.com", 993, "tls", "smtp-mail.outlook.com", 587, "starttls"),
        ["hotmail.com"] = ("Microsoft Outlook", "outlook.office365.com", 993, "tls", "smtp-mail.outlook.com", 587, "starttls"),
        ["live.com"] = ("Microsoft Outlook", "outlook.office365.com", 993, "tls", "smtp-mail.outlook.com", 587, "starttls"),
        ["msn.com"] = ("Microsoft Outlook", "outlook.office365.com", 993, "tls", "smtp-mail.outlook.com", 587, "starttls"),
        ["icloud.com"] = ("iCloud Mail", "imap.mail.me.com", 993, "tls", "smtp.mail.me.com", 587, "starttls"),
        ["me.com"] = ("iCloud Mail", "imap.mail.me.com", 993, "tls", "smtp.mail.me.com", 587, "starttls"),
        ["zoho.com"] = ("Zoho Mail", "imap.zoho.com", 993, "tls", "smtp.zoho.com", 465, "tls"),
        ["zoho.eu"] = ("Zoho Mail", "imap.zoho.eu", 993, "tls", "smtp.zoho.eu", 465, "tls"),
        ["yahoo.com"] = ("Yahoo Mail", "imap.mail.yahoo.com", 993, "tls", "smtp.mail.yahoo.com", 465, "tls"),
        ["rambler.ru"] = ("Rambler", "imap.rambler.ru", 993, "tls", "smtp.rambler.ru", 465, "tls"),
    };

    public static string ExtractDomain(string email)
    {
        int at = (email ?? "").LastIndexOf('@');
        return at >= 0 && at + 1 < email!.Length ? email[(at + 1)..].Trim().ToLowerInvariant() : "";
    }

    public static DiscoveredMailSettings Guess(string email)
    {
        var domain = ExtractDomain(email);
        if (domain == "") return new("Mail", "", 993, "tls", "", 465, "tls", false);
        if (Known.TryGetValue(domain, out var hit))
            return new(hit.Name, hit.ImapHost, hit.ImapPort, hit.ImapSec, hit.SmtpHost, hit.SmtpPort, hit.SmtpSec, false);
        return new(domain, "mail." + domain, 993, "tls", "mail." + domain, 465, "tls", false);
    }

    public static async Task<DiscoveredMailSettings> DiscoverAsync(string email, bool allowProbe = true, CancellationToken ct = default)
    {
        var domain = ExtractDomain(email);
        if (domain == "") return Guess(email);
        if (Known.TryGetValue(domain, out var hit))
            return new(hit.Name, hit.ImapHost, hit.ImapPort, hit.ImapSec, hit.SmtpHost, hit.SmtpPort, hit.SmtpSec, false);

        var baseline = Guess(email);
        if (!allowProbe) return baseline;

        static async Task<bool> ProbeAsync(string host, int port, CancellationToken token)
        {
            try {
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(token);
                cts.CancelAfter(1500);
                using var tcp = new TcpClient();
                await tcp.ConnectAsync(host, port, cts.Token);
                return tcp.Connected;
            } catch { return false; }
        }

        string imapHost = baseline.ImapHost; int imapPort = 993; string imapSec = "tls";
        foreach (var (h, p, s) in new[] {
            ("imap." + domain, 993, "tls"), ("mail." + domain, 993, "tls"),
            ("imap." + domain, 143, "starttls"), ("mail." + domain, 143, "starttls")
        }) {
            if (await ProbeAsync(h, p, ct)) { imapHost = h; imapPort = p; imapSec = s; break; }
        }

        string smtpHost = baseline.SmtpHost; int smtpPort = 465; string smtpSec = "tls";
        foreach (var (h, p, s) in new[] {
            ("smtp." + domain, 465, "tls"), ("mail." + domain, 465, "tls"),
            ("smtp." + domain, 587, "starttls"), ("mail." + domain, 587, "starttls")
        }) {
            if (await ProbeAsync(h, p, ct)) { smtpHost = h; smtpPort = p; smtpSec = s; break; }
        }

        return new(domain, imapHost, imapPort, imapSec, smtpHost, smtpPort, smtpSec, true);
    }
}

internal static partial class MimeCodec
{
    static MimeCodec()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
    }

    public sealed record MimeAttachment(int Index, string Filename, string ContentType, bool Inline, long SizeBytes, byte[] Data);
    public sealed record ParsedMimeMail(
        string Subject,
        List<(string Name, string Address)> From,
        List<(string Name, string Address)> To,
        List<(string Name, string Address)> Cc,
        List<(string Name, string Address)> ReplyTo,
        string MessageId,
        string References,
        string DateIso,
        string TextBody,
        List<MimeAttachment> Attachments
    );

    public static string SanitizeHeaderValue(string? input) =>
        Regex.Replace(input ?? "", @"[\r\n\0]+", " ").Trim();

    public static bool IsSafeHost(string host)
    {
        var h = (host ?? "").Trim();
        return h.Length is >= 1 and <= 253 && !Regex.IsMatch(h, @"[\s/\\:?#<>\""'@]");
    }

    public static string DecodeModifiedUtf7(string input)
    {
        if (string.IsNullOrEmpty(input) || !input.Contains('&')) return input;
        var sb = new StringBuilder(input.Length);
        for (int i = 0; i < input.Length; i++) {
            if (input[i] != '&') { sb.Append(input[i]); continue; }
            int end = input.IndexOf('-', i + 1);
            if (end < 0) { sb.Append(input[i]); continue; }
            if (end == i + 1) { sb.Append('&'); i = end; continue; }
            string b64 = input[(i + 1)..end].Replace(',', '/');
            while (b64.Length % 4 != 0) b64 += '=';
            try {
                byte[] bytes = Convert.FromBase64String(b64);
                sb.Append(Encoding.BigEndianUnicode.GetString(bytes));
            } catch { sb.Append(input, i, end - i + 1); }
            i = end;
        }
        return sb.ToString();
    }

    public static string EncodeRfc2047(string value)
    {
        var clean = SanitizeHeaderValue(value);
        if (clean == "" || clean.All(c => c <= 0x7E)) return clean;
        return "=?UTF-8?B?" + Convert.ToBase64String(Encoding.UTF8.GetBytes(clean)) + "?=";
    }

    public static string DecodeRfc2047(string input)
    {
        if (string.IsNullOrEmpty(input)) return "";
        var collapsed = Regex.Replace(input, @"\?=\s+=\?", "?==?");
        return Regex.Replace(collapsed, @"=\?([^?]+)\?([BQ])\?([^?]*)\?=", m => {
            var charset = m.Groups[1].Value.Trim();
            var encKind = m.Groups[2].Value.ToUpperInvariant();
            var payload = m.Groups[3].Value;
            try {
                var enc = ResolveEncoding(charset);
                byte[] bytes;
                if (encKind == "B") {
                    bytes = Convert.FromBase64String(payload);
                } else {
                    payload = payload.Replace('_', ' ');
                    bytes = DecodeQuotedPrintableBytes(Encoding.ASCII.GetBytes(payload));
                }
                return enc.GetString(bytes);
            } catch { return m.Value; }
        }, RegexOptions.IgnoreCase);
    }

    public static Encoding ResolveEncoding(string? charset)
    {
        var c = (charset ?? "").Trim().Trim('"', '\'').ToLowerInvariant();
        if (c is "" or "utf-8" or "utf8") return Encoding.UTF8;
        if (c is "us-ascii" or "ascii") return Encoding.ASCII;
        try { return Encoding.GetEncoding(c); }
        catch { return Encoding.UTF8; }
    }

    public static byte[] DecodeQuotedPrintableBytes(byte[] src)
    {
        using var ms = new MemoryStream(src.Length);
        for (int i = 0; i < src.Length; i++) {
            byte b = src[i];
            if (b == (byte)'=' && i + 2 < src.Length) {
                if (src[i + 1] == (byte)'\r' && src[i + 2] == (byte)'\n') { i += 2; continue; }
                if (src[i + 1] == (byte)'\n') { i += 1; continue; }
                int h1 = HexVal(src[i + 1]), h2 = HexVal(src[i + 2]);
                if (h1 >= 0 && h2 >= 0) {
                    ms.WriteByte((byte)((h1 << 4) | h2));
                    i += 2;
                    continue;
                }
            } else if (b == (byte)'=' && i + 1 < src.Length && src[i + 1] == (byte)'\n') {
                i += 1; continue;
            }
            ms.WriteByte(b);
        }
        return ms.ToArray();
    }

    static int HexVal(byte b) => b switch {
        >= (byte)'0' and <= (byte)'9' => b - '0',
        >= (byte)'A' and <= (byte)'F' => b - 'A' + 10,
        >= (byte)'a' and <= (byte)'f' => b - 'a' + 10,
        _ => -1
    };

    public static List<(string Name, string Address)> ParseAddressList(string? raw)
    {
        var outList = new List<(string Name, string Address)>();
        if (string.IsNullOrWhiteSpace(raw)) return outList;
        var current = new StringBuilder();
        bool inQuotes = false;
        int depth = 0;
        foreach (char ch in raw) {
            if (ch == '"') inQuotes = !inQuotes;
            else if (!inQuotes && ch == '<') depth++;
            else if (!inQuotes && ch == '>' && depth > 0) depth--;
            if (ch == ',' && !inQuotes && depth == 0) {
                AddAddr(current.ToString());
                current.Clear();
            } else current.Append(ch);
        }
        AddAddr(current.ToString());
        return outList;

        void AddAddr(string piece)
        {
            var item = DecodeRfc2047(piece).Trim();
            if (item == "") return;
            var angle = Regex.Match(item, @"^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$");
            if (angle.Success) {
                var name = angle.Groups[1].Value.Trim().Trim('"');
                outList.Add((name, angle.Groups[2].Value.Trim()));
            } else if (item.Contains('@')) {
                var clean = item.Trim('<', '>', ' ', '"');
                outList.Add(("", clean));
            }
        }
    }

    public static (Dictionary<string, string> Headers, int BodyStart) SplitHeadersAndBody(byte[] raw)
    {
        int i = 0;
        int bodyStart = raw.Length;
        for (; i < raw.Length; i++) {
            if (raw[i] == (byte)'\n') {
                if (i == 0 || (i == 1 && raw[0] == (byte)'\r')) { bodyStart = i + 1; break; }
                int prev = i - 1;
                if (raw[prev] == (byte)'\r') prev--;
                if (prev >= 0 && raw[prev] == (byte)'\n') { bodyStart = i + 1; break; }
            }
        }
        int headLen = Math.Min(bodyStart, raw.Length);
        string headStr;
        try { headStr = new UTF8Encoding(false, true).GetString(raw, 0, headLen); }
        catch { headStr = Encoding.Latin1.GetString(raw, 0, headLen); }
        var lines = headStr.Replace("\r\n", "\n").Split('\n');
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string? curName = null;
        var curVal = new StringBuilder();
        foreach (var line in lines) {
            if (line.Length == 0) continue;
            if ((line[0] == ' ' || line[0] == '\t') && curName != null) {
                curVal.Append(' ').Append(line.Trim());
            } else {
                if (curName != null) AppendHeader(headers, curName, curVal.ToString());
                int colon = line.IndexOf(':');
                if (colon > 0) {
                    curName = line[..colon].Trim();
                    curVal.Clear();
                    curVal.Append(line[(colon + 1)..].Trim());
                } else curName = null;
            }
        }
        if (curName != null) AppendHeader(headers, curName, curVal.ToString());
        return (headers, bodyStart);

        static void AppendHeader(Dictionary<string, string> map, string name, string val)
        {
            if (map.TryGetValue(name, out var existing)) map[name] = existing + ", " + val;
            else map[name] = val;
        }
    }

    public static string? HeaderParam(string? headerVal, string paramName)
    {
        if (string.IsNullOrEmpty(headerVal)) return null;
        var m = Regex.Match(headerVal, $@"(?:^|;)\s*{Regex.Escape(paramName)}\s*=\s*(?:""([^""]*)""|([^;\s]*))", RegexOptions.IgnoreCase);
        if (!m.Success) return null;
        var raw = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
        return DecodeRfc2047(raw.Trim());
    }

    public static ParsedMimeMail ParseRaw(byte[] raw)
    {
        var (headers, bodyStart) = SplitHeadersAndBody(raw);
        string subj = DecodeRfc2047(headers.GetValueOrDefault("subject", ""));
        var from = ParseAddressList(headers.GetValueOrDefault("from"));
        var to = ParseAddressList(headers.GetValueOrDefault("to"));
        var cc = ParseAddressList(headers.GetValueOrDefault("cc"));
        var replyTo = ParseAddressList(headers.GetValueOrDefault("reply-to"));
        var msgId = SanitizeHeaderValue(headers.GetValueOrDefault("message-id", ""));
        var refs = SanitizeHeaderValue(headers.GetValueOrDefault("references", ""));
        string dateIso = DateTimeOffset.TryParse(headers.GetValueOrDefault("date", ""), out var dto)
            ? dto.ToUniversalTime().ToString("O") : DateTimeOffset.UtcNow.ToString("O");

        var textParts = new List<string>();
        var htmlParts = new List<string>();
        var attachments = new List<MimeAttachment>();

        void WalkPart(byte[] partBytes)
        {
            var (ph, bs) = SplitHeadersAndBody(partBytes);
            var ct = ph.GetValueOrDefault("content-type", "text/plain; charset=utf-8");
            var mime = ct.Split(';')[0].Trim().ToLowerInvariant();
            var boundary = HeaderParam(ct, "boundary");
            var payload = partBytes[Math.Min(bs, partBytes.Length)..];

            if (mime.StartsWith("multipart/", StringComparison.Ordinal) && !string.IsNullOrEmpty(boundary)) {
                foreach (var child in SplitMultipart(payload, boundary)) WalkPart(child);
                return;
            }

            var cte = ph.GetValueOrDefault("content-transfer-encoding", "").Trim().ToLowerInvariant();
            byte[] decoded;
            if (cte == "base64") {
                try {
                    var cleanB64 = Regex.Replace(Encoding.ASCII.GetString(payload), @"\s+", "");
                    decoded = Convert.FromBase64String(cleanB64);
                } catch { decoded = payload; }
            } else if (cte == "quoted-printable") {
                decoded = DecodeQuotedPrintableBytes(payload);
            } else {
                decoded = payload;
            }

            var disp = ph.GetValueOrDefault("content-disposition", "");
            var dispType = disp.Split(';')[0].Trim().ToLowerInvariant();
            var filename = HeaderParam(disp, "filename") ?? HeaderParam(ct, "name") ?? "";
            bool hasCid = ph.ContainsKey("content-id");
            bool isAtt = dispType == "attachment" || filename != "" || (!mime.StartsWith("text/", StringComparison.Ordinal) && !mime.StartsWith("multipart/", StringComparison.Ordinal));
            if (isAtt && (dispType == "attachment" || filename != "" || mime != "text/plain" && mime != "text/html")) {
                bool isInline = dispType == "inline" || (hasCid && dispType != "attachment");
                string finalName = filename != "" ? filename : ($"attachment-{attachments.Count + 1}" + ExtensionFromMime(mime));
                attachments.Add(new(attachments.Count, Path.GetFileName(finalName), mime, isInline, decoded.Length, decoded));
                return;
            }

            var enc = ResolveEncoding(HeaderParam(ct, "charset"));
            var text = enc.GetString(decoded);
            if (mime == "text/html") htmlParts.Add(HtmlToPlainText(text));
            else textParts.Add(text);
        }

        WalkPart(raw);
        string bodyText = textParts.Count > 0 ? string.Join("\n\n", textParts).Trim() : string.Join("\n\n", htmlParts).Trim();
        return new(subj, from, to, cc, replyTo, msgId, refs, dateIso, bodyText, attachments);
    }

    static List<byte[]> SplitMultipart(byte[] data, string boundary)
    {
        var result = new List<byte[]>();
        string rawStr = Encoding.Latin1.GetString(data);
        string marker = "--" + boundary;
        int pos = rawStr.IndexOf(marker, StringComparison.Ordinal);
        while (pos >= 0) {
            int afterMarker = pos + marker.Length;
            if (afterMarker + 2 <= rawStr.Length && rawStr[afterMarker] == '-' && rawStr[afterMarker + 1] == '-') break;
            if (afterMarker < rawStr.Length && rawStr[afterMarker] == '\r') afterMarker++;
            if (afterMarker < rawStr.Length && rawStr[afterMarker] == '\n') afterMarker++;
            int next = rawStr.IndexOf("\n" + marker, afterMarker, StringComparison.Ordinal);
            if (next < 0) next = rawStr.IndexOf(marker, afterMarker, StringComparison.Ordinal);
            if (next < 0) break;
            int sliceEnd = next > afterMarker && rawStr[next - 1] == '\r' ? next - 1 : next;
            if (sliceEnd > afterMarker) {
                int count = sliceEnd - afterMarker;
                var seg = new byte[count];
                Buffer.BlockCopy(data, afterMarker, seg, 0, count);
                result.Add(seg);
            }
            pos = next + (rawStr[next] == '\n' ? 1 : 0);
        }
        return result;
    }

    static string ExtensionFromMime(string mime) => mime switch {
        "application/pdf" => ".pdf",
        "image/png" => ".png",
        "image/jpeg" => ".jpg",
        "text/csv" => ".csv",
        _ => ".bin",
    };

    static string HtmlToPlainText(string html)
    {
        if (string.IsNullOrEmpty(html)) return "";
        string s = Regex.Replace(html, @"<(script|style)[^>]*>[\s\S]*?</\1>", "", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"<\s*br\s*/?>", "\n", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"</(p|div|li|tr|h[1-6])>", "\n", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"<[^>]+>", "");
        s = System.Net.WebUtility.HtmlDecode(s);
        return Regex.Replace(s, @"\n{3,}", "\n\n").Trim();
    }
}

internal sealed class DirectImapSession : IAsyncDisposable
{
    readonly DirectAccountConfig cfg;
    readonly Func<X509Certificate2?, SslPolicyErrors, bool>? certValidator;
    TcpClient? tcp;
    Stream? stream;
    int tagSeq;
    readonly List<byte> readBuf = [];

    public DirectImapSession(DirectAccountConfig cfg, Func<X509Certificate2?, SslPolicyErrors, bool>? certValidator = null)
    {
        this.cfg = cfg;
        this.certValidator = certValidator;
    }

    public async Task ConnectAsync(CancellationToken ct = default)
    {
        if (!MimeCodec.IsSafeHost(cfg.ImapHost) || cfg.ImapPort is < 1 or > 65535)
            throw new MailError(Ui.T("invalidImapServerAddressOrPort"));
        tcp = new TcpClient();
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(20000);
        await tcp.ConnectAsync(cfg.ImapHost, cfg.ImapPort, cts.Token);
        Stream net = tcp.GetStream();
        if (cfg.ImapSecurity.Equals("tls", StringComparison.OrdinalIgnoreCase)) {
            net = await WrapTlsAsync(net, cfg.ImapHost, cts.Token);
        }
        stream = net;
        var greeting = await ReadLineAsync(cts.Token);
        if (!greeting.StartsWith("*", StringComparison.Ordinal))
            throw new MailError(Ui.T("noGreetingFromTheImapServer"));

        if (cfg.ImapSecurity.Equals("starttls", StringComparison.OrdinalIgnoreCase)) {
            var st = await CommandAsync("STARTTLS", cts.Token);
            if (!st.Ok) throw new MailError(Ui.T("theImapServerDoesNotSupport"));
            stream = await WrapTlsAsync(stream, cfg.ImapHost, cts.Token);
        }

        string user = QuoteImap(cfg.Username is { Length: > 0 } u ? u : cfg.Email);
        string pass = QuoteImap(cfg.Password);
        var login = await CommandAsync($"LOGIN {user} {pass}", cts.Token);
        if (!login.Ok) throw new MailError(Ui.T("incorrectEmailLoginOrPassword"));
    }

    async Task<SslStream> WrapTlsAsync(Stream inner, string host, CancellationToken ct)
    {
        var ssl = new SslStream(inner, false, (_, cert, _, errors) =>
            certValidator != null ? certValidator(cert as X509Certificate2 ?? (cert != null ? new X509Certificate2(cert) : null), errors) : errors == SslPolicyErrors.None);
        await ssl.AuthenticateAsClientAsync(new SslClientAuthenticationOptions {
            TargetHost = host,
            EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
        }, ct);
        return ssl;
    }

    static string QuoteImap(string s) => "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", "") + "\"";

    sealed record ImapLine(string Text, List<byte[]> Literals);
    sealed record ImapReply(bool Ok, string TaggedText, List<ImapLine> Untagged);

    async Task<string> ReadLineAsync(CancellationToken ct)
    {
        var bytes = await ReadLineBytesAsync(ct);
        return Encoding.ASCII.GetString(bytes);
    }

    async Task<byte[]> ReadLineBytesAsync(CancellationToken ct)
    {
        var buf = new byte[4096];
        while (true) {
            int nl = readBuf.IndexOf((byte)'\n');
            if (nl >= 0) {
                int len = nl > 0 && readBuf[nl - 1] == (byte)'\r' ? nl - 1 : nl;
                var outBytes = readBuf.Take(len).ToArray();
                readBuf.RemoveRange(0, nl + 1);
                return outBytes;
            }
            int read = await stream!.ReadAsync(buf, ct);
            if (read == 0) throw new IOException(Ui.T("imapConnectionInterrupted"));
            for (int i = 0; i < read; i++) readBuf.Add(buf[i]);
        }
    }

    async Task<byte[]> ReadExactAsync(int count, CancellationToken ct)
    {
        var outBytes = new byte[count];
        int copied = Math.Min(count, readBuf.Count);
        if (copied > 0) {
            readBuf.CopyTo(0, outBytes, 0, copied);
            readBuf.RemoveRange(0, copied);
        }
        while (copied < count) {
            int read = await stream!.ReadAsync(outBytes.AsMemory(copied, count - copied), ct);
            if (read == 0) throw new IOException(Ui.T("imapReadInterrupted"));
            copied += read;
        }
        return outBytes;
    }

    async Task<ImapReply> CommandAsync(string command, CancellationToken ct = default, byte[]? rawPayload = null)
    {
        string tag = "A" + (++tagSeq).ToString(CultureInfo.InvariantCulture);
        if (rawPayload != null) {
            string hdr = $"{tag} {command} {{{rawPayload.Length}}}\r\n";
            await stream!.WriteAsync(Encoding.UTF8.GetBytes(hdr), ct);
            await stream.FlushAsync(ct);
            var cont = await ReadLineAsync(ct);
            if (!cont.StartsWith("+", StringComparison.Ordinal))
                throw new MailError(Ui.T("theImapServerRefusedToSave"));
            await stream.WriteAsync(rawPayload, ct);
            await stream.WriteAsync(Encoding.ASCII.GetBytes("\r\n"), ct);
        } else {
            await stream!.WriteAsync(Encoding.UTF8.GetBytes($"{tag} {command}\r\n"), ct);
        }
        await stream.FlushAsync(ct);

        var untagged = new List<ImapLine>();
        while (true) {
            string line = await ReadLineAsync(ct);
            var lits = new List<byte[]>();
            while (Regex.Match(line, @"\{(\d+)\}\s*$") is { Success: true } litMatch && int.TryParse(litMatch.Groups[1].Value, out int size) && size is >= 0 and <= 32 * 1024 * 1024) {
                lits.Add(await ReadExactAsync(size, ct));
                string rest = await ReadLineAsync(ct);
                line = line + "\n" + rest;
            }
            if (line.StartsWith(tag + " ", StringComparison.OrdinalIgnoreCase)) {
                string rest = line[(tag.Length + 1)..];
                bool ok = rest.StartsWith("OK", StringComparison.OrdinalIgnoreCase);
                return new(ok, rest, untagged);
            }
            if (line.StartsWith("*", StringComparison.Ordinal)) {
                untagged.Add(new(line, lits));
            }
        }
    }

    public async Task<JsonObject> ListFoldersAsync(CancellationToken ct = default)
    {
        var list = await CommandAsync("LIST \"\" \"*\"", ct);
        if (!list.Ok) throw new MailError(Ui.T("couldNotGetFolders"));
        var folders = new JsonArray();
        foreach (var entry in list.Untagged) {
            var m = Regex.Match(entry.Text, @"^\*\s+LIST\s+\(([^)]*)\)\s+(?:""[^""]*""|NIL)\s+(?:""([^""]+)""|(\S+))\s*$", RegexOptions.IgnoreCase);
            if (!m.Success) continue;
            string attrs = m.Groups[1].Value;
            if (attrs.Contains(@"\Noselect", StringComparison.OrdinalIgnoreCase)) continue;
            string rawPath = m.Groups[2].Success ? m.Groups[2].Value : m.Groups[3].Value;
            string display = MimeCodec.DecodeModifiedUtf7(rawPath);
            string role = ResolveFolderRole(attrs, display);
            long unseen = 0;
            try {
                var st = await CommandAsync($"STATUS {QuoteImap(rawPath)} (UNSEEN)", ct);
                if (st.Ok) {
                    foreach (var sline in st.Untagged) {
                        var um = Regex.Match(sline.Text, @"UNSEEN\s+(\d+)", RegexOptions.IgnoreCase);
                        if (um.Success && long.TryParse(um.Groups[1].Value, out long u)) unseen = u;
                    }
                }
            } catch { /* ignore unseen failure per folder */ }
            folders.Add(new JsonObject {
                ["path"] = rawPath,
                ["displayName"] = display,
                ["role"] = role,
                ["unseen"] = unseen,
            });
        }
        return new JsonObject { ["folders"] = folders };
    }

    static string ResolveFolderRole(string attrs, string display)
    {
        if (display.Equals("INBOX", StringComparison.OrdinalIgnoreCase)) return "inbox";
        if (attrs.Contains(@"\Sent", StringComparison.OrdinalIgnoreCase)) return "sent";
        if (attrs.Contains(@"\Drafts", StringComparison.OrdinalIgnoreCase)) return "drafts";
        if (attrs.Contains(@"\Trash", StringComparison.OrdinalIgnoreCase)) return "trash";
        if (attrs.Contains(@"\Junk", StringComparison.OrdinalIgnoreCase) || attrs.Contains(@"\Spam", StringComparison.OrdinalIgnoreCase)) return "junk";
        if (attrs.Contains(@"\Archive", StringComparison.OrdinalIgnoreCase) || attrs.Contains(@"\All", StringComparison.OrdinalIgnoreCase)) return "archive";
        var low = display.ToLowerInvariant();
        if (low is "sent" or "sent items" or "sent messages" or "отправленные") return "sent";
        if (low is "drafts" or "draft" or "черновики") return "drafts";
        if (low is "trash" or "deleted" or "deleted items" or "корзина") return "trash";
        if (low is "spam" or "junk" or "junk e-mail" or "спам") return "junk";
        if (low is "archive" or "архив") return "archive";
        return "custom";
    }

    public async Task<JsonObject> ListMessagesAsync(string mailbox, int page, int pageSize, string query, CancellationToken ct = default)
    {
        var sel = await CommandAsync($"SELECT {QuoteImap(mailbox)}", ct);
        if (!sel.Ok) throw new MailError(Ui.T("couldNotOpenFolder0", mailbox));

        var search = await CommandAsync("UID SEARCH ALL", ct);
        if (!search.Ok) throw new MailError(Ui.T("couldNotGetTheMessageList"));
        var uids = new List<long>();
        foreach (var line in search.Untagged) {
            if (!line.Text.StartsWith("* SEARCH", StringComparison.OrdinalIgnoreCase)) continue;
            foreach (var tok in line.Text[8..].Split(' ', StringSplitOptions.RemoveEmptyEntries))
                if (long.TryParse(tok, out long uid)) uids.Add(uid);
        }
        uids.Sort((a, b) => b.CompareTo(a));

        var allHeaders = new List<JsonObject>();
        string cleanQ = (query ?? "").Trim();
        int skip = cleanQ == "" ? Math.Max(0, (page - 1) * pageSize) : 0;
        var targetUids = cleanQ == "" ? uids.Skip(skip).Take(pageSize).ToList() : uids.Take(250).ToList();

        if (targetUids.Count > 0) {
            string uidSet = string.Join(",", targetUids);
            var fetch = await CommandAsync($"UID FETCH {uidSet} (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID CONTENT-TYPE)] BODYSTRUCTURE)", ct);
            if (!fetch.Ok) throw new MailError(Ui.T("couldNotLoadMessageHeaders"));

            foreach (var entry in fetch.Untagged) {
                if (!entry.Text.Contains("FETCH", StringComparison.OrdinalIgnoreCase) || entry.Literals.Count == 0) continue;
                var uidM = Regex.Match(entry.Text, @"\bUID\s+(\d+)", RegexOptions.IgnoreCase);
                if (!uidM.Success) continue;
                long uid = long.Parse(uidM.Groups[1].Value, CultureInfo.InvariantCulture);
                var flagsM = Regex.Match(entry.Text, @"\bFLAGS\s+\(([^)]*)\)", RegexOptions.IgnoreCase);
                string flags = flagsM.Success ? flagsM.Groups[1].Value : "";
                bool seen = flags.Contains(@"\Seen", StringComparison.OrdinalIgnoreCase);
                bool flagged = flags.Contains(@"\Flagged", StringComparison.OrdinalIgnoreCase);
                var sizeM = Regex.Match(entry.Text, @"\bRFC822\.SIZE\s+(\d+)", RegexOptions.IgnoreCase);
                long size = sizeM.Success ? long.Parse(sizeM.Groups[1].Value, CultureInfo.InvariantCulture) : 0;

                var (hdrs, _) = MimeCodec.SplitHeadersAndBody(entry.Literals[0]);
                string subj = MimeCodec.DecodeRfc2047(hdrs.GetValueOrDefault("subject", ""));
                var from = MimeCodec.ParseAddressList(hdrs.GetValueOrDefault("from"));
                var to = MimeCodec.ParseAddressList(hdrs.GetValueOrDefault("to"));
                string msgId = MimeCodec.SanitizeHeaderValue(hdrs.GetValueOrDefault("message-id", ""));
                string dateIso = DateTimeOffset.TryParse(hdrs.GetValueOrDefault("date", ""), out var dto)
                    ? dto.ToUniversalTime().ToString("O") : DateTimeOffset.UtcNow.ToString("O");
                bool hasAtt = entry.Text.Contains(@"""attachment""", StringComparison.OrdinalIgnoreCase) ||
                    hdrs.GetValueOrDefault("content-type", "").Contains("multipart/mixed", StringComparison.OrdinalIgnoreCase);

                if (cleanQ != "" &&
                    !subj.Contains(cleanQ, StringComparison.OrdinalIgnoreCase) &&
                    !from.Any(x => x.Name.Contains(cleanQ, StringComparison.OrdinalIgnoreCase) || x.Address.Contains(cleanQ, StringComparison.OrdinalIgnoreCase)) &&
                    !to.Any(x => x.Address.Contains(cleanQ, StringComparison.OrdinalIgnoreCase))) {
                    continue;
                }

                var row = new JsonObject {
                    ["uid"] = uid,
                    ["seen"] = seen,
                    ["flagged"] = flagged,
                    ["hasAttachments"] = hasAtt,
                    ["sizeBytes"] = size,
                    ["subject"] = subj,
                    ["messageId"] = msgId,
                    ["dateIso"] = dateIso,
                    ["from"] = ToAddressArray(from),
                    ["to"] = ToAddressArray(to),
                };
                allHeaders.Add(row);
            }
        }

        allHeaders.Sort((a, b) => (b["uid"]?.GetValue<long>() ?? 0).CompareTo(a["uid"]?.GetValue<long>() ?? 0));
        int total = cleanQ == "" ? uids.Count : allHeaders.Count;
        var pageItems = cleanQ == "" ? allHeaders : allHeaders.Skip((page - 1) * pageSize).Take(pageSize).ToList();
        var msgArr = new JsonArray();
        foreach (var item in pageItems) msgArr.Add(item);
        return new JsonObject { ["total"] = total, ["messages"] = msgArr };
    }

    static JsonArray ToAddressArray(List<(string Name, string Address)> items)
    {
        var arr = new JsonArray();
        foreach (var (name, addr) in items) arr.Add(new JsonObject { ["name"] = name, ["address"] = addr });
        return arr;
    }

    public async Task<(JsonObject Detail, MimeCodec.ParsedMimeMail Parsed)> FetchMessageAsync(string mailbox, long uid, bool markSeen, CancellationToken ct = default)
    {
        var sel = await CommandAsync($"SELECT {QuoteImap(mailbox)}", ct);
        if (!sel.Ok) throw new MailError(Ui.T("couldNotOpenFolder0", mailbox));
        var fetch = await CommandAsync($"UID FETCH {uid} (UID FLAGS BODY.PEEK[])", ct);
        if (!fetch.Ok) throw new MailError(Ui.T("couldNotReadTheMessage"));
        var line = fetch.Untagged.FirstOrDefault(x => x.Literals.Count > 0);
        if (line == null) throw new MailError(Ui.T("messageNotFound"));

        var flagsM = Regex.Match(line.Text, @"\bFLAGS\s+\(([^)]*)\)", RegexOptions.IgnoreCase);
        string flags = flagsM.Success ? flagsM.Groups[1].Value : "";
        bool seen = flags.Contains(@"\Seen", StringComparison.OrdinalIgnoreCase);
        bool flagged = flags.Contains(@"\Flagged", StringComparison.OrdinalIgnoreCase);

        if (markSeen && !seen) {
            await CommandAsync($"UID STORE {uid} +FLAGS.SILENT (\\Seen)", ct);
            seen = true;
        }

        var parsed = MimeCodec.ParseRaw(line.Literals[0]);
        var atts = new JsonArray();
        foreach (var a in parsed.Attachments) {
            atts.Add(new JsonObject {
                ["index"] = a.Index,
                ["filename"] = a.Filename,
                ["contentType"] = a.ContentType,
                ["inline"] = a.Inline,
                ["sizeBytes"] = a.SizeBytes,
            });
        }
        var detail = new JsonObject {
            ["uid"] = uid,
            ["seen"] = seen,
            ["flagged"] = flagged,
            ["subject"] = parsed.Subject,
            ["from"] = ToAddressArray(parsed.From),
            ["to"] = ToAddressArray(parsed.To),
            ["cc"] = ToAddressArray(parsed.Cc),
            ["replyTo"] = ToAddressArray(parsed.ReplyTo),
            ["messageId"] = parsed.MessageId,
            ["references"] = parsed.References,
            ["dateIso"] = parsed.DateIso,
            ["text"] = parsed.TextBody,
            ["attachments"] = atts,
        };
        return (detail, parsed);
    }

    public async Task<byte[]> DownloadAttachmentAsync(string mailbox, long uid, int attachmentIndex, CancellationToken ct = default)
    {
        var (_, parsed) = await FetchMessageAsync(mailbox, uid, markSeen: false, ct);
        var att = parsed.Attachments.FirstOrDefault(a => a.Index == attachmentIndex);
        if (att == null) throw new MailError(Ui.T("attachmentNotFound"));
        return att.Data;
    }

    public async Task SetFlagsAsync(string mailbox, long uid, bool? seen, bool? flagged, CancellationToken ct = default)
    {
        var sel = await CommandAsync($"SELECT {QuoteImap(mailbox)}", ct);
        if (!sel.Ok) throw new MailError(Ui.T("couldNotOpenFolder0", mailbox));
        if (seen.HasValue)
            await CommandAsync($"UID STORE {uid} {(seen.Value ? "+FLAGS.SILENT" : "-FLAGS.SILENT")} (\\Seen)", ct);
        if (flagged.HasValue)
            await CommandAsync($"UID STORE {uid} {(flagged.Value ? "+FLAGS.SILENT" : "-FLAGS.SILENT")} (\\Flagged)", ct);
    }

    public async Task MoveOrDeleteAsync(string mailbox, long uid, string targetMailbox, bool deletePermanent, CancellationToken ct = default)
    {
        var sel = await CommandAsync($"SELECT {QuoteImap(mailbox)}", ct);
        if (!sel.Ok) throw new MailError(Ui.T("couldNotOpenFolder0", mailbox));
        if (deletePermanent) {
            await CommandAsync($"UID STORE {uid} +FLAGS.SILENT (\\Deleted)", ct);
            await CommandAsync("EXPUNGE", ct);
            return;
        }
        var mv = await CommandAsync($"UID MOVE {uid} {QuoteImap(targetMailbox)}", ct);
        if (mv.Ok) return;
        var cp = await CommandAsync($"UID COPY {uid} {QuoteImap(targetMailbox)}", ct);
        if (!cp.Ok) throw new MailError(Ui.T("couldNotMoveTheMessage"));
        await CommandAsync($"UID STORE {uid} +FLAGS.SILENT (\\Deleted)", ct);
        await CommandAsync("EXPUNGE", ct);
    }

    public async Task TryAppendSentAsync(byte[] rawMime, CancellationToken ct = default)
    {
        try {
            var folderRes = await ListFoldersAsync(ct);
            var sentFolder = folderRes.Items("folders").FirstOrDefault(f => f.Str("role") == "sent")?.Str("path");
            if (!string.IsNullOrEmpty(sentFolder))
                await CommandAsync($"APPEND {QuoteImap(sentFolder)} (\\Seen)", ct, rawMime);
        } catch { /* best-effort Sent copy */ }
    }

    public async ValueTask DisposeAsync()
    {
        try {
            if (stream != null) await CommandAsync("LOGOUT");
        } catch { /* ignore */ }
        stream?.Dispose();
        tcp?.Dispose();
    }
}

internal static class DirectSmtpClient
{
    public static async Task VerifyLoginAsync(
        DirectAccountConfig cfg,
        Func<X509Certificate2?, SslPolicyErrors, bool>? certValidator = null,
        CancellationToken ct = default)
    {
        await SendOrVerifyAsync(cfg, null, null, "", "", "", [], "", "", certValidator, verifyOnly: true, ct);
    }

    public static async Task<byte[]> SendAsync(
        DirectAccountConfig cfg,
        string toCsv,
        string ccCsv,
        string subject,
        string textBody,
        List<(string Filename, byte[] Data)> attachments,
        string inReplyTo = "",
        string references = "",
        Func<X509Certificate2?, SslPolicyErrors, bool>? certValidator = null,
        CancellationToken ct = default)
    {
        return await SendOrVerifyAsync(cfg, toCsv, ccCsv, subject, textBody, inReplyTo, attachments, inReplyTo, references, certValidator, verifyOnly: false, ct);
    }

    static async Task<byte[]> SendOrVerifyAsync(
        DirectAccountConfig cfg,
        string? toCsv,
        string? ccCsv,
        string subject,
        string textBody,
        string _unused,
        List<(string Filename, byte[] Data)> attachments,
        string inReplyTo,
        string references,
        Func<X509Certificate2?, SslPolicyErrors, bool>? certValidator,
        bool verifyOnly,
        CancellationToken ct)
    {
        if (!MimeCodec.IsSafeHost(cfg.SmtpHost) || cfg.SmtpPort is < 1 or > 65535)
            throw new MailError(Ui.T("invalidSmtpServerAddressOrPort"));

        using var tcp = new TcpClient();
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(25000);
        await tcp.ConnectAsync(cfg.SmtpHost, cfg.SmtpPort, cts.Token);

        Stream stream = tcp.GetStream();
        async Task<SslStream> WrapTls(Stream inner)
        {
            var ssl = new SslStream(inner, false, (_, cert, _, errors) =>
                certValidator != null ? certValidator(cert as X509Certificate2 ?? (cert != null ? new X509Certificate2(cert) : null), errors) : errors == SslPolicyErrors.None);
            await ssl.AuthenticateAsClientAsync(new SslClientAuthenticationOptions {
                TargetHost = cfg.SmtpHost,
                EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
            }, cts.Token);
            return ssl;
        }

        if (cfg.SmtpSecurity.Equals("tls", StringComparison.OrdinalIgnoreCase))
            stream = await WrapTls(stream);

        using var readerHolder = new StreamHolder(stream);
        var buf = new List<byte>();

        async Task<(int Code, string Text)> ReadReply()
        {
            var sb = new StringBuilder();
            var chunk = new byte[2048];
            int code = 0;
            while (true) {
                int nl = buf.IndexOf((byte)'\n');
                while (nl < 0) {
                    int n = await stream.ReadAsync(chunk, cts.Token);
                    if (n == 0) throw new IOException(Ui.T("smtpConnectionInterrupted"));
                    for (int i = 0; i < n; i++) buf.Add(chunk[i]);
                    nl = buf.IndexOf((byte)'\n');
                }
                int len = nl > 0 && buf[nl - 1] == (byte)'\r' ? nl - 1 : nl;
                string line = Encoding.UTF8.GetString(buf.Take(len).ToArray());
                buf.RemoveRange(0, nl + 1);
                if (sb.Length > 0) sb.Append('\n');
                sb.Append(line);
                if (line.Length >= 4 && int.TryParse(line[..3], out int parsedCode)) {
                    code = parsedCode;
                    if (line[3] == ' ') break;
                } else break;
            }
            return (code, sb.ToString());
        }

        async Task<(int Code, string Text)> Cmd(string line)
        {
            await stream.WriteAsync(Encoding.UTF8.GetBytes(line + "\r\n"), cts.Token);
            await stream.FlushAsync(cts.Token);
            return await ReadReply();
        }

        var (greetCode, greetMsg) = await ReadReply();
        if (greetCode != 220) throw new MailError(Ui.T("smtpNoResponseCode") + greetMsg + ")");

        var (_, ehloText) = await Cmd("EHLO mail-bebest.local");
        if (cfg.SmtpSecurity.Equals("starttls", StringComparison.OrdinalIgnoreCase)) {
            var (stCode, stMsg) = await Cmd("STARTTLS");
            if (stCode != 220) throw new MailError(Ui.T("smtpStarttlsError") + stMsg);
            stream = await WrapTls(stream);
            readerHolder.Update(stream);
            buf.Clear();
            (_, ehloText) = await Cmd("EHLO mail-bebest.local");
        }

        string user = cfg.Username is { Length: > 0 } u ? u : cfg.Email;
        if (ehloText.Contains("PLAIN", StringComparison.OrdinalIgnoreCase)) {
            string plainToken = Convert.ToBase64String(Encoding.UTF8.GetBytes($"\0{user}\0{cfg.Password}"));
            var (ac, am) = await Cmd("AUTH PLAIN " + plainToken);
            if (ac != 235) throw new MailError(Ui.T("smtpAuthenticationError") + ac + "): " + am);
        } else {
            var (a1, m1) = await Cmd("AUTH LOGIN");
            if (a1 != 334) throw new MailError(Ui.T("smtpAuthLoginError") + m1);
            var (a2, m2) = await Cmd(Convert.ToBase64String(Encoding.UTF8.GetBytes(user)));
            if (a2 != 334) throw new MailError(Ui.T("smtpLoginRejected") + m2);
            var (a3, m3) = await Cmd(Convert.ToBase64String(Encoding.UTF8.GetBytes(cfg.Password)));
            if (a3 != 235) throw new MailError(Ui.T("smtpPasswordRejected") + a3 + ")");
        }

        if (verifyOnly) {
            await Cmd("QUIT");
            return [];
        }

        var recipients = MimeCodec.ParseAddressList(toCsv).Concat(MimeCodec.ParseAddressList(ccCsv))
            .Select(r => r.Address.Trim())
            .Where(a => Regex.IsMatch(a, @"^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$"))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (recipients.Count == 0) throw new MailError(Ui.T("enterAValidRecipientEmailAddress"));

        var (mc, mm) = await Cmd($"MAIL FROM:<{MimeCodec.SanitizeHeaderValue(cfg.Email)}>");
        if (mc >= 400) throw new MailError(Ui.T("smtpMailFromError") + mm);
        foreach (var rcpt in recipients) {
            var (rc, rm) = await Cmd($"RCPT TO:<{rcpt}>");
            if (rc >= 400) throw new MailError(Ui.T("recipientRejected01", rcpt, rm));
        }

        var (dc, dm) = await Cmd("DATA");
        if (dc != 354) throw new MailError(Ui.T("smtpDataError") + dm);

        byte[] rawMime = BuildMimeMessage(cfg, toCsv ?? "", ccCsv ?? "", subject, textBody, attachments, inReplyTo, references);
        string textStr = Encoding.Latin1.GetString(rawMime);
        string stuffed = Regex.Replace(textStr, @"(^|\r\n)\.", "$1..");
        await stream.WriteAsync(Encoding.Latin1.GetBytes(stuffed + "\r\n.\r\n"), cts.Token);
        await stream.FlushAsync(cts.Token);
        var (sc, sm) = await ReadReply();
        if (sc >= 400) throw new MailError(Ui.T("messageNotSent") + sc + Ui.T("errorDetail") + sm);
        try { await Cmd("QUIT"); } catch { /* ignore */ }
        return rawMime;
    }

    sealed class StreamHolder(Stream s) : IDisposable
    {
        Stream current = s;
        public void Update(Stream next) => current = next;
        public void Dispose() => current.Dispose();
    }

    public static byte[] BuildMimeMessage(
        DirectAccountConfig cfg,
        string toCsv,
        string ccCsv,
        string subject,
        string textBody,
        List<(string Filename, byte[] Data)> attachments,
        string inReplyTo,
        string references)
    {
        string msgId = $"<{Guid.NewGuid():N}@{(MailAutoDiscover.ExtractDomain(cfg.Email) is { Length: > 0 } d ? d : "mail-bebest.local")}>";
        string fromHdr = string.IsNullOrWhiteSpace(cfg.DisplayName)
            ? $"<{MimeCodec.SanitizeHeaderValue(cfg.Email)}>"
            : $"{MimeCodec.EncodeRfc2047(cfg.DisplayName)} <{MimeCodec.SanitizeHeaderValue(cfg.Email)}>";

        var sb = new StringBuilder();
        sb.Append("From: ").Append(fromHdr).Append("\r\n");
        sb.Append("To: ").Append(MimeCodec.SanitizeHeaderValue(toCsv)).Append("\r\n");
        if (!string.IsNullOrWhiteSpace(ccCsv))
            sb.Append("Cc: ").Append(MimeCodec.SanitizeHeaderValue(ccCsv)).Append("\r\n");
        sb.Append("Subject: ").Append(MimeCodec.EncodeRfc2047(subject)).Append("\r\n");
        sb.Append("Date: ").Append(DateTimeOffset.UtcNow.ToString("ddd, dd MMM yyyy HH:mm:ss +0000", CultureInfo.InvariantCulture)).Append("\r\n");
        sb.Append("Message-ID: ").Append(msgId).Append("\r\n");
        if (!string.IsNullOrWhiteSpace(inReplyTo))
            sb.Append("In-Reply-To: ").Append(MimeCodec.SanitizeHeaderValue(inReplyTo)).Append("\r\n");
        if (!string.IsNullOrWhiteSpace(references))
            sb.Append("References: ").Append(MimeCodec.SanitizeHeaderValue(references)).Append("\r\n");
        sb.Append("MIME-Version: 1.0\r\n");

        string bodyB64 = ChunkBase64(Encoding.UTF8.GetBytes((textBody ?? "").Replace("\r\n", "\n").Replace("\n", "\r\n")));
        if (attachments.Count == 0) {
            sb.Append("Content-Type: text/plain; charset=UTF-8\r\n");
            sb.Append("Content-Transfer-Encoding: base64\r\n\r\n");
            sb.Append(bodyB64).Append("\r\n");
        } else {
            string boundary = "----=_MailBebest_" + Guid.NewGuid().ToString("N");
            sb.Append($"Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n");
            sb.Append("--").Append(boundary).Append("\r\n");
            sb.Append("Content-Type: text/plain; charset=UTF-8\r\n");
            sb.Append("Content-Transfer-Encoding: base64\r\n\r\n");
            sb.Append(bodyB64).Append("\r\n");
            foreach (var (fname, bytes) in attachments) {
                string cleanName = MimeCodec.SanitizeHeaderValue(Path.GetFileName(fname));
                sb.Append("--").Append(boundary).Append("\r\n");
                sb.Append($"Content-Type: application/octet-stream; name=\"{MimeCodec.EncodeRfc2047(cleanName)}\"\r\n");
                sb.Append($"Content-Disposition: attachment; filename=\"{MimeCodec.EncodeRfc2047(cleanName)}\"\r\n");
                sb.Append("Content-Transfer-Encoding: base64\r\n\r\n");
                sb.Append(ChunkBase64(bytes)).Append("\r\n");
            }
            sb.Append("--").Append(boundary).Append("--\r\n");
        }
        return Encoding.ASCII.GetBytes(sb.ToString());
    }

    static string ChunkBase64(byte[] data)
    {
        string b64 = Convert.ToBase64String(data);
        if (b64.Length <= 76) return b64;
        var sb = new StringBuilder(b64.Length + (b64.Length / 76) * 2);
        for (int i = 0; i < b64.Length; i += 76) {
            if (i > 0) sb.Append("\r\n");
            sb.Append(b64, i, Math.Min(76, b64.Length - i));
        }
        return sb.ToString();
    }
}
