using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json.Nodes;

namespace MailBebest;

internal sealed record ContactEntry(
    string DisplayName,
    string Email,
    string Subtitle,
    string Initials,
    string Tint,
    bool IsRecent,
    string LastSubject,
    string LastAt,
    long? UserId,
    string Source)
{
    public string MetaLine => string.IsNullOrWhiteSpace(Subtitle) ? Email : $"{Email}  ·  {Subtitle}";
}

internal sealed record PmTaskRow(
    long Id,
    long ProjectId,
    string ProjectName,
    string Title,
    string Description,
    string Status,
    string Priority,
    string DueText,
    DateTime? DueDate,
    long? AssigneeId,
    string AssigneeName,
    string AssigneeEmail)
{
    public string StatusLabel => Status switch {
        "done" => Ui.T("done"),
        "review" => Ui.T("inReview"),
        "progress" => Ui.T("inProgress"),
        _ => Ui.T("pending"),
    };

    public string PriorityLabel => Priority switch {
        "urgent" => Ui.T("urgent"),
        "high" => Ui.T("high"),
        "low" => Ui.T("low"),
        _ => Ui.T("medium"),
    };

    public string PriorityColor => Priority switch {
        "urgent" => "#EF4444",
        "high" => "#F59E0B",
        "low" => "#10B981",
        _ => "#3B82F6",
    };

    public string StatusColor => Status switch {
        "done" => "#10B981",
        "review" => "#8B5CF6",
        "progress" => "#2563EB",
        _ => "#64748B",
    };

    public bool IsOverdue => Status != "done" && DueDate.HasValue && DueDate.Value < DateTime.Now;
    public string DueDay => DueDate.HasValue ? DueDate.Value.ToString("dd") : "—";
    public string DueMonth => DueDate.HasValue ? DueDate.Value.ToString("MMM").ToUpperInvariant() : "";
    public string UrgencyColor => IsOverdue ? "#EF4444" : (DueDate.HasValue && DueDate.Value.Date == DateTime.Today ? "#F59E0B" : "#2563EB");

    public string SummaryLine => $"{ProjectName}  ·  {StatusLabel}  ·  {PriorityLabel}" + (DueText != "" ? $"  ·  {DueText}" : "");
}

internal sealed record PmProjectRow(
    long Id,
    string Name,
    string Client,
    string Status,
    int TotalTasks,
    int OpenTasks)
{
    public int DoneTasks => Math.Max(0, TotalTasks - OpenTasks);
    public int ProgressPct => TotalTasks <= 0 ? 0 : (int)Math.Round(DoneTasks * 100.0 / TotalTasks);
    public string SummaryLine => Ui.T("projectSummary", Client, OpenTasks, TotalTasks, ProgressPct);
}

internal static class BlueMailData
{
    static readonly string[] Palette = ["#D97757", "#2F80ED", "#1E9E75", "#9B51E0", "#D95F94", "#2D9CDB", "#E28B25"];

    public static string PickTint(string seed)
    {
        if (string.IsNullOrEmpty(seed)) return Palette[0];
        int h = 0;
        foreach (char ch in seed) h = (h * 31 + ch) & 0x7fffffff;
        return Palette[h % Palette.Length];
    }

    public static string ExtractInitials(string name, string email)
    {
        string clean = (name ?? "").Trim();
        if (clean.Length == 0) clean = (email ?? "@").Split('@')[0];
        var parts = clean.Split([' ', '.', '_', '-'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length >= 2)
            return (StringInfo.GetNextTextElement(parts[0]) + StringInfo.GetNextTextElement(parts[1])).ToUpperInvariant();
        if (parts.Length == 1 && parts[0].Length > 0)
            return StringInfo.GetNextTextElement(parts[0]).ToUpperInvariant();
        return "@";
    }

    public static bool IsServiceAddress(JsonNode row)
    {
        var from = row.Items("from").FirstOrDefault();
        var addr = from.Str("address").Trim().ToLowerInvariant();
        var name = from.Str("name").Trim().ToLowerInvariant();
        var subj = row.Str("subject").Trim().ToLowerInvariant();
        if (addr == "") return true;
        foreach (var token in new[] { "noreply", "no-reply", "donotreply", "mailer-daemon", "postmaster", "notification", "notifications", "billing", "invoice", "newsletter", "alerts", "support@", "bot@" }) {
            if (addr.Contains(token, StringComparison.Ordinal)) return true;
        }
        if (name.Contains("support") || name.Contains("service") || name.Contains("beget") || name.Contains("github") || name.Contains("google") || name.Contains("system"))
            return true;
        if (subj.Contains("invoice") || subj.Contains("հաշիվ") || subj.Contains("վճար"))
            return true;
        return false;
    }

    public static List<ContactEntry> BuildContactList(JsonObject cachedContacts, string search = "")
    {
        var map = new Dictionary<string, ContactEntry>(StringComparer.OrdinalIgnoreCase);

        foreach (var node in cachedContacts.Items("recent").OfType<JsonObject>()) {
            var email = node.Str("email").Trim().ToLowerInvariant();
            if (email == "") continue;
            var name = node.Str("name").Trim();
            if (name == "") name = email.Split('@')[0];
            map[email] = new ContactEntry(
                name,
                email,
                node.Str("lastSubject"),
                ExtractInitials(name, email),
                PickTint(email),
                IsRecent: true,
                LastSubject: node.Str("lastSubject"),
                LastAt: node.Str("lastAt"),
                UserId: null,
                Source: "recent"
            );
        }

        foreach (var node in cachedContacts.Items("directory").OfType<JsonObject>()) {
            var email = node.Str("email").Trim().ToLowerInvariant();
            if (email == "") continue;
            var name = node.Str("name").Trim();
            if (name == "") name = email.Split('@')[0];
            string role = node.Str("roleTitle");
            string dept = node.Str("department");
            string sub = string.Join(" · ", new[] { role, dept }.Where(x => !string.IsNullOrWhiteSpace(x)));
            long? uid = long.TryParse(node.Str("userId"), out long idVal) && idVal > 0 ? idVal : null;
            if (map.TryGetValue(email, out var existing)) {
                map[email] = existing with {
                    DisplayName = name.Length >= existing.DisplayName.Length ? name : existing.DisplayName,
                    Subtitle = sub != "" ? sub : existing.Subtitle,
                    UserId = uid,
                    Source = node.Str("source") is { Length: > 0 } s ? s : "corporate",
                };
            } else {
                map[email] = new ContactEntry(
                    name,
                    email,
                    sub,
                    ExtractInitials(name, email),
                    PickTint(email),
                    IsRecent: false,
                    LastSubject: "",
                    LastAt: "",
                    UserId: uid,
                    Source: node.Str("source") is { Length: > 0 } s ? s : "corporate"
                );
            }
        }

        string q = (search ?? "").Trim();
        IEnumerable<ContactEntry> list = map.Values;
        if (q.Length > 0) {
            list = list.Where(c =>
                c.DisplayName.Contains(q, StringComparison.OrdinalIgnoreCase)
                || c.Email.Contains(q, StringComparison.OrdinalIgnoreCase)
                || c.Subtitle.Contains(q, StringComparison.OrdinalIgnoreCase));
        }

        return list
            .OrderByDescending(c => c.IsRecent)
            .ThenBy(c => c.DisplayName, StringComparer.CurrentCultureIgnoreCase)
            .ToList();
    }

    public static (List<PmProjectRow> Projects, List<PmTaskRow> Tasks, string UserName, string UserEmail, long UserId) ParsePmState(JsonObject? state)
    {
        if (state == null) return ([], [], "", "", 0);
        var me = state["me"];
        long meId = long.TryParse(me.Str("id"), out long m) ? m : 0;
        string meName = me.Str("name");
        string meEmail = me.Str("email");

        var usersById = new Dictionary<long, (string Name, string Email)>();
        foreach (var u in state.Items("users").OfType<JsonNode>()) {
            if (long.TryParse(u.Str("id"), out long uid))
                usersById[uid] = (u.Str("name"), u.Str("email"));
        }

        var projectsById = new Dictionary<long, string>();
        var rawTasks = state.Items("tasks").OfType<JsonNode>().ToList();
        var projectRows = new List<PmProjectRow>();

        foreach (var p in state.Items("projects").OfType<JsonNode>()) {
            if (!long.TryParse(p.Str("id"), out long pid)) continue;
            string pName = p.Str("name");
            projectsById[pid] = pName;
            var pTasks = rawTasks.Where(t => long.TryParse(t.Str("projectId"), out long tp) && tp == pid).ToList();
            int open = pTasks.Count(t => t.Str("status") != "done");
            projectRows.Add(new PmProjectRow(pid, pName, p.Str("client"), p.Str("status"), pTasks.Count, open));
        }

        var taskRows = new List<PmTaskRow>();
        foreach (var t in rawTasks) {
            if (!long.TryParse(t.Str("id"), out long tid)) continue;
            long pid = long.TryParse(t.Str("projectId"), out long tp) ? tp : 0;
            long? aid = long.TryParse(t.Str("assigneeId"), out long ta) && ta > 0 ? ta : null;
            string aName = "";
            string aEmail = "";
            if (aid.HasValue && usersById.TryGetValue(aid.Value, out var uinfo)) {
                aName = uinfo.Name;
                aEmail = uinfo.Email;
            }
            string rawDue = t.Str("due");
            DateTime? parsedDue = DateTime.TryParse(rawDue, out var dt) ? dt : null;
            string dueLabel = parsedDue.HasValue ? parsedDue.Value.ToString(rawDue.Contains('T') || rawDue.Contains(':') ? "dd.MM.yyyy HH:mm" : "dd.MM.yyyy") : rawDue;
            taskRows.Add(new PmTaskRow(
                tid,
                pid,
                projectsById.GetValueOrDefault(pid, Ui.T("project")),
                t.Str("title"),
                t.Str("description"),
                t.Str("status"),
                t.Str("priority"),
                dueLabel,
                parsedDue,
                aid,
                aName,
                aEmail
            ));
        }

        return (projectRows, taskRows, meName, meEmail, meId);
    }
}
