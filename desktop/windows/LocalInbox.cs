
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace MailBebest;

// A dedicated directory for this Windows user, never the program's installation directory.
internal sealed class Vault(string folder, byte[]? entropy = null)
{
    internal string Folder => folder;
    bool ready;

    internal void Prepare()
    {
        if (ready) return;
        var dir = Directory.CreateDirectory(folder);
        if (dir.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new IOException("Unexpected link in mail storage");
        using var user = WindowsIdentity.GetCurrent();
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        foreach (var sid in new[] { user.User!, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
        dir.SetAccessControl(acl);
        ready = true;
    }

    public void Write(string key, string data)
    {
        Prepare();
        var file = Path.Combine(folder, key);
        var cipher = ProtectedData.Protect(Encoding.UTF8.GetBytes(data), entropy, DataProtectionScope.CurrentUser);
        var temp = file + ".tmp";
        File.Delete(temp);
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            stream.Write(cipher);
            stream.Flush(true);
        }
        File.Move(temp, file, true);
    }

    public string Read(string key)
    {
        try {
            var bytes = File.ReadAllBytes(Path.Combine(folder, key));
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(bytes, entropy, DataProtectionScope.CurrentUser));
        } catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException) { return ""; }
    }

    public void Remove(string key)
    {
        foreach (var suffix in new[] { "", ".tmp" }) {
            var target = Path.Combine(folder, key + suffix);
            if (File.Exists(target)) File.Delete(target);
        }
    }
}

// The binding is created on interactive login, retained during token rotation and discarded at logout.
// Never derive a filesystem path from a user-controlled mailbox or filename.
internal sealed class LocalInbox
{
    readonly Vault work;
    readonly JsonObject state;
    readonly JsonObject boxes;
    string selected = "";

    public LocalInbox(Vault root, Guid binding)
    {
        root.Prepare();
        work = new Vault(Path.Combine(root.Folder, "Work"), binding.ToByteArray());
        work.Prepare();
        try { state = JsonNode.Parse(work.Read("index.bin")) as JsonObject ?? new(); }
        catch (JsonException) { state = new(); }
        boxes = state["boxes"] as JsonObject ?? new();
        if (state["boxes"] == null) state["boxes"] = boxes;
        selected = state.Str("selected");
    }

    static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    static string Key(Account box) => Hash(box.Id + "\n" + box.Email);
    static string Message(string box, JsonNode item) => Hash(string.Join("\n", box, item.Str("uid"),
        item.Str("messageId"), item.Str("dateIso"), item.Str("subject"), item.Str("sizeBytes"))) + ".msgbin";

    public JsonNode? Current => boxes[selected];
    public Account? Selected => Current is JsonNode entry ? new(entry.Str("accountId"), entry.Str("email")) : null;
    public List<Account> SavedAccounts => boxes.Select(p => new Account(p.Value.Str("accountId"), p.Value.Str("email"))).ToList();
    public JsonNode? Snapshot(Account box) => boxes[Key(box)];
    public void Select(Account box)
    {
        string key = Key(box);
        if (boxes[key] != null && selected != key) {
            selected = key;
            Commit();
        }
    }
    public void RestrictTo(IEnumerable<Account> allowed)
    {
        var keep = allowed.Select(Key).ToHashSet();
        bool changed = false;
        foreach (var k in boxes.Select(x => x.Key).Where(k => !keep.Contains(k)).ToList()) {
            boxes.Remove(k); changed = true;
        }
        if (selected != "" && !keep.Contains(selected)) { selected = boxes.FirstOrDefault().Key ?? ""; changed = true; }
        if (changed) Commit();
    }
    public void Save(Account box, JsonNode list)
    {
        string key = Key(box);
        if (selected == key && JsonNode.DeepEquals(Current?["list"], list)) return;
        selected = key;
        boxes[key] = new JsonObject {
            ["email"] = box.Email, ["accountId"] = box.Id, ["list"] = list.DeepClone()
        };
        Commit();
    }
    void Commit()
    {
        state["selected"] = selected;
        work.Write("index.bin", state.ToJsonString());
        var live = new HashSet<string>();
        foreach (var pair in boxes)
            foreach (var item in (pair.Value?["list"]).Items("messages").OfType<JsonNode>())
                live.Add(Message(pair.Key, item));
        foreach (var file in Directory.EnumerateFiles(work.Folder, "*.msgbin"))
            if (!live.Contains(Path.GetFileName(file))) work.Remove(Path.GetFileName(file));
    }

    public bool HasBody(Account box, JsonNode item)
    {
        var key = Key(box);
        return boxes[key] != null && File.Exists(Path.Combine(work.Folder, Message(key, item)));
    }

    public void SaveBody(Account box, JsonNode item, JsonNode mail)
    {
        var key = Key(box);
        var file = Message(key, item);
        if (mail.Str("uid") != item.Str("uid") ||
            !(boxes[key]?["list"]).Items("messages").OfType<JsonNode>().Any(m => Message(key, m) == file)) return;
        string payload = mail.ToJsonString();
        if (payload.Length <= 2_000_000 && !File.Exists(Path.Combine(work.Folder, file))) work.Write(file, payload);
    }
    public JsonNode? ReadBody(Account box, JsonNode item)
    {
        var key = Key(box);
        if (boxes[key] == null) return null;
        string payload = work.Read(Message(key, item));
        if (payload.Length == 0) return null;
        try {
            var mail = JsonNode.Parse(payload);
            return mail.Str("uid") == item.Str("uid") ? mail : null;
        } catch (JsonException) { return null; }
    }
    public void Clear()
    {
        boxes.Clear(); selected = "";
        work.Remove("index.bin");
        foreach (var file in Directory.EnumerateFiles(work.Folder, "*.msgbin*"))
            work.Remove(Path.GetFileName(file));
    }
}