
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
    static readonly byte[] AesMagic = "AESG"u8.ToArray();
    const string MasterKeyFile = "master.key";
    internal string Folder => folder;
    bool ready;
    byte[]? aesKey;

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

    byte[] GetOrCreateAesKey()
    {
        if (aesKey != null) return aesKey;
        Prepare();
        var path = Path.Combine(folder, MasterKeyFile);
        if (File.Exists(path)) {
            try {
                var raw = ProtectedData.Unprotect(File.ReadAllBytes(path), entropy, DataProtectionScope.CurrentUser);
                if (raw.Length == 32) { aesKey = raw; return aesKey; }
            } catch { /* re-key only if unreadable/corrupt */ }
        }
        var fresh = RandomNumberGenerator.GetBytes(32);
        WriteAtomic(path, ProtectedData.Protect(fresh, entropy, DataProtectionScope.CurrentUser));
        aesKey = fresh;
        return aesKey;
    }

    static void WriteAtomic(string file, byte[] bytes)
    {
        var temp = file + ".tmp";
        File.Delete(temp);
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            stream.Write(bytes);
            stream.Flush(true);
        }
        File.Move(temp, file, true);
    }

    public void WriteBytes(string key, byte[] plainBytes, bool useAesGcm = false)
    {
        Prepare();
        var file = Path.Combine(folder, key);
        byte[] cipher;
        if (useAesGcm) {
            byte[] k = GetOrCreateAesKey();
            byte[] nonce = RandomNumberGenerator.GetBytes(12);
            byte[] tag = new byte[16];
            byte[] body = new byte[plainBytes.Length];
            using (var gcm = new AesGcm(k, 16)) gcm.Encrypt(nonce, plainBytes, body, tag, entropy);
            cipher = new byte[AesMagic.Length + nonce.Length + tag.Length + body.Length];
            AesMagic.CopyTo(cipher, 0);
            nonce.CopyTo(cipher, AesMagic.Length);
            tag.CopyTo(cipher, AesMagic.Length + nonce.Length);
            body.CopyTo(cipher, AesMagic.Length + nonce.Length + tag.Length);
        } else {
            cipher = ProtectedData.Protect(plainBytes, entropy, DataProtectionScope.CurrentUser);
        }
        WriteAtomic(file, cipher);
    }

    public byte[]? ReadBytes(string key)
    {
        try {
            var file = Path.Combine(folder, key);
            if (!File.Exists(file)) return null;
            var cipher = File.ReadAllBytes(file);
            if (cipher.Length >= AesMagic.Length + 12 + 16 && cipher.AsSpan(0, 4).SequenceEqual(AesMagic)) {
                byte[] k = GetOrCreateAesKey();
                var nonce = cipher.AsSpan(4, 12);
                var tag = cipher.AsSpan(16, 16);
                var body = cipher.AsSpan(32);
                byte[] plain = new byte[body.Length];
                using var gcm = new AesGcm(k, 16);
                gcm.Decrypt(nonce, body, tag, plain, entropy);
                return plain;
            }
            return ProtectedData.Unprotect(cipher, entropy, DataProtectionScope.CurrentUser);
        } catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException) { return null; }
    }

    public void Write(string key, string data) => WriteBytes(key, Encoding.UTF8.GetBytes(data), useAesGcm: false);

    public string Read(string key)
    {
        var bytes = ReadBytes(key);
        return bytes == null ? "" : Encoding.UTF8.GetString(bytes);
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

    internal string VaultFolder => work.Folder;

    static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    static string Key(Account box) => Hash(box.Id + "\n" + box.Email);
    static string Message(string box, JsonNode item) => Hash(string.Join("\n", box, item.Str("uid"),
        item.Str("messageId"), item.Str("dateIso"), item.Str("subject"), item.Str("sizeBytes"))) + ".msgbin";
    static string AttachmentKey(string boxKey, string folder, string uid, string attIdx) =>
        "att_" + Hash(string.Join("\n", boxKey, folder, uid, attIdx)) + ".attbin";

    public JsonNode? Current => boxes[selected];
    public Account? Selected => Current is JsonNode entry ? new(entry.Str("accountId"), entry.Str("email")) : null;
    public List<Account> SavedAccounts => boxes.Select(p => new Account(p.Value.Str("accountId"), p.Value.Str("email"))).ToList();
    public JsonNode? Snapshot(Account box) => boxes[Key(box)];
    public JsonNode? FolderSnapshot(Account box, string mailbox)
    {
        var b = boxes[Key(box)];
        if (b == null) return null;
        if (b["folders"]?[mailbox] is JsonNode f) return f;
        return mailbox.Equals("INBOX", StringComparison.OrdinalIgnoreCase) ? b["list"] : null;
    }

    public JsonNode? CachedFolders(Account box) => boxes[Key(box)]?["folderTree"];

    public void SaveFolders(Account box, JsonNode foldersResult)
    {
        string key = Key(box);
        if (boxes[key] is not JsonObject entry) {
            entry = new JsonObject { ["email"] = box.Email, ["accountId"] = box.Id, ["list"] = new JsonObject() };
            boxes[key] = entry;
        }
        entry["folderTree"] = foldersResult.DeepClone();
        Commit();
    }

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
    public void Save(Account box, JsonNode list, string mailbox = "INBOX")
    {
        string key = Key(box);
        bool isInbox = mailbox.Equals("INBOX", StringComparison.OrdinalIgnoreCase);
        if (boxes[key] is not JsonObject entry) {
            entry = new JsonObject {
                ["email"] = box.Email, ["accountId"] = box.Id,
                ["list"] = isInbox ? list.DeepClone() : new JsonObject(),
                ["folders"] = new JsonObject { [mailbox] = list.DeepClone() },
            };
            boxes[key] = entry;
            selected = key;
            Commit();
            return;
        }
        entry["email"] = box.Email;
        entry["accountId"] = box.Id;
        if (entry["folders"] is not JsonObject foldersObj) {
            foldersObj = new JsonObject();
            entry["folders"] = foldersObj;
        }
        bool changed = selected != key || !JsonNode.DeepEquals(foldersObj[mailbox], list);
        selected = key;
        if (isInbox) entry["list"] = list.DeepClone();
        foldersObj[mailbox] = list.DeepClone();
        if (changed) Commit();
    }
    void Commit()
    {
        state["selected"] = selected;
        work.WriteBytes("index.bin", Encoding.UTF8.GetBytes(state.ToJsonString()), useAesGcm: true);
        var live = new HashSet<string>();
        foreach (var pair in boxes) {
            foreach (var item in (pair.Value?["list"]).Items("messages").OfType<JsonNode>())
                live.Add(Message(pair.Key, item));
            if (pair.Value?["folders"] is JsonObject fObj) {
                foreach (var fp in fObj)
                    foreach (var item in fp.Value.Items("messages").OfType<JsonNode>())
                        live.Add(Message(pair.Key, item));
            }
        }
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
        if (mail.Str("uid") != item.Str("uid") || boxes[key] == null) return;
        bool inBoxList = (boxes[key]?["list"]).Items("messages").OfType<JsonNode>().Any(m => Message(key, m) == file);
        if (!inBoxList && boxes[key]?["folders"] is JsonObject fObj) {
            inBoxList = fObj.Any(fp => fp.Value.Items("messages").OfType<JsonNode>().Any(m => Message(key, m) == file));
        }
        if (!inBoxList) return;
        string payload = mail.ToJsonString();
        if (payload.Length <= 4_000_000 && !File.Exists(Path.Combine(work.Folder, file))) {
            work.WriteBytes(file, Encoding.UTF8.GetBytes(payload), useAesGcm: true);
        }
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

    public void SaveAttachment(Account box, string mailbox, string uid, string attIdx, byte[] data)
    {
        var key = Key(box);
        if (boxes[key] == null || data.Length == 0 || data.Length > 8_000_000) return;
        work.WriteBytes(AttachmentKey(key, mailbox, uid, attIdx), data, useAesGcm: true);
    }

    public byte[]? ReadAttachment(Account box, string mailbox, string uid, string attIdx)
    {
        var key = Key(box);
        if (boxes[key] == null) return null;
        return work.ReadBytes(AttachmentKey(key, mailbox, uid, attIdx));
    }

    public void SaveContacts(JsonNode contactsObj) =>
        work.WriteBytes("contacts.bin", Encoding.UTF8.GetBytes(contactsObj.ToJsonString()), useAesGcm: true);

    public JsonObject ReadContacts()
    {
        try {
            var raw = work.Read("contacts.bin");
            return string.IsNullOrWhiteSpace(raw) ? new JsonObject() : (JsonNode.Parse(raw) as JsonObject ?? new JsonObject());
        } catch { return new JsonObject(); }
    }

    public void MergeCorrespondents(Account box, JsonNode list)
    {
        var cur = ReadContacts();
        var recent = cur["recent"] as JsonArray ?? new JsonArray();
        var seen = new Dictionary<string, JsonObject>(StringComparer.OrdinalIgnoreCase);
        foreach (var node in recent.OfType<JsonObject>()) {
            var em = node.Str("email").Trim().ToLowerInvariant();
            if (em != "") seen[em] = node;
        }
        bool dirty = false;
        foreach (var msg in list.Items("messages").OfType<JsonNode>()) {
            var dt = msg.Str("dateIso");
            var subj = msg.Str("subject");
            foreach (var person in msg.Items("from").Concat(msg.Items("to")).OfType<JsonNode>()) {
                var email = person.Str("address").Trim().ToLowerInvariant();
                if (email == "" || !email.Contains('@') || email.Equals(box.Email, StringComparison.OrdinalIgnoreCase)) continue;
                var name = person.Str("name").Trim();
                if (!seen.TryGetValue(email, out var entry) || string.CompareOrdinal(dt, entry.Str("lastAt")) > 0) {
                    seen[email] = new JsonObject {
                        ["email"] = email,
                        ["name"] = name != "" ? name : (entry?.Str("name") is { Length: > 0 } prev ? prev : email.Split('@')[0]),
                        ["lastAt"] = dt,
                        ["lastSubject"] = subj,
                    };
                    dirty = true;
                }
            }
        }
        if (!dirty) return;
        var sorted = new JsonArray(seen.Values
            .OrderByDescending(v => v.Str("lastAt"))
            .Take(80)
            .Select(v => (JsonNode)v.DeepClone())
            .ToArray());
        cur["recent"] = sorted;
        SaveContacts(cur);
    }

    public void SavePmState(JsonNode stateNode) =>
        work.WriteBytes("pm_cache.bin", Encoding.UTF8.GetBytes(stateNode.ToJsonString()), useAesGcm: true);

    public JsonObject? ReadPmState()
    {
        try {
            var raw = work.Read("pm_cache.bin");
            return string.IsNullOrWhiteSpace(raw) ? null : JsonNode.Parse(raw) as JsonObject;
        } catch { return null; }
    }

    public (int Files, long Bytes) GetStorageStats()
    {
        try {
            var files = Directory.GetFiles(work.Folder).Where(f => !Path.GetFileName(f).Equals("master.key", StringComparison.OrdinalIgnoreCase)).ToArray();
            long total = files.Sum(f => { try { return new FileInfo(f).Length; } catch { return 0L; } });
            return (files.Length, total);
        } catch { return (0, 0); }
    }

    public void ClearCacheOnly()
    {
        foreach (var pattern in new[] { "*.msgbin*", "*.attbin*" })
            foreach (var file in Directory.EnumerateFiles(work.Folder, pattern))
                work.Remove(Path.GetFileName(file));
        Commit();
    }

    public void Clear()
    {
        boxes.Clear(); selected = "";
        work.Remove("index.bin");
        work.Remove("contacts.bin");
        work.Remove("pm_cache.bin");
        foreach (var pattern in new[] { "*.msgbin*", "*.attbin*", "master.key*" })
            foreach (var file in Directory.EnumerateFiles(work.Folder, pattern))
                work.Remove(Path.GetFileName(file));
    }
}