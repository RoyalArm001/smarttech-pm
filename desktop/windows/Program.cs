using System;
using System.IO;
using System.Threading;
using System.Windows;
using Velopack;

namespace MailBebest;

internal static class Program
{
    internal static readonly string Data = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SmartTech", "MailBebest");

    [STAThread]
    public static int Main(string[] args)
    {
        VelopackApp.Build().OnBeforeUninstallFastCallback(_ => DesktopOptions.Uninstall()).Run();
        var app = new Application();
#if DEBUG
        if (args.Length == 2 && args[0] == "--test") return Smoke.Run(app, args[1]);
#endif
        using var instance = new Mutex(true, @"Local\SmartTech.MailBebest", out bool first);
        using var wake = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\SmartTech.MailBebest.Show");
        if (!first) { wake.Set(); return 0; }
        using var api = new MailApi(new Vault(Data));
        var window = new MainWindow(api);
        var waiter = ThreadPool.RegisterWaitForSingleObject(wake, (_, _) => app.Dispatcher.InvokeAsync(window.Restore), null, -1, false);
        try { return app.Run(window); }
        finally { waiter.Unregister(null); }
    }
}
