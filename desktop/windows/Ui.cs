using System.Collections.Generic;
using System.Globalization;
using System.Text.Json;
using System.Windows;

namespace MailBebest;

// Native labels only. Message contents and the embedded PM site have their own language.
internal static class Ui
{
    static readonly Dictionary<string, Dictionary<string, string>> Labels = Load();
    static Dictionary<string, Dictionary<string, string>> Load()
    {
        using var stream = typeof(Ui).Assembly.GetManifestResourceStream("MailBebest.NativeUi.json")!;
        return JsonSerializer.Deserialize<Dictionary<string, Dictionary<string, string>>>(stream)!;
    }

    internal static string Language { get; private set; } = "hy";
    internal static string Resolve(string? saved) => saved is "en" or "ru" or "hy" ? saved :
        CultureInfo.CurrentUICulture.TwoLetterISOLanguageName switch { "ru" => "ru", "en" => "en", _ => "hy" };

    internal static void Apply(string language, ResourceDictionary resources)
    {
        Language = Resolve(language);
        foreach (var (key, labels) in Labels)
            resources["ui." + key] = labels[Language];
    }

    internal static string T(string key, params object?[] args)
    {
        var text = Labels[key][Language];
        return args.Length == 0 ? text : string.Format(text, args);
    }
}
