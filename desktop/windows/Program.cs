using System;
using System.IO;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows;
using Microsoft.Win32;
using Velopack;

namespace MailBebest;

internal static class Program
{
    internal static readonly string Data = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SmartTech", "MailBebest");

    internal static string InstallFolder => AppContext.BaseDirectory;

    internal static bool IsInstalledInProgramFiles {
        get {
            string exe = (Environment.ProcessPath ?? AppContext.BaseDirectory).TrimEnd('\\', '/');
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            return (!string.IsNullOrEmpty(pf) && exe.StartsWith(pf, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrEmpty(pf86) && exe.StartsWith(pf86, StringComparison.OrdinalIgnoreCase));
        }
    }

    static string PipeName {
        get {
            string sid = WindowsIdentity.GetCurrent().User?.Value ?? Environment.UserName;
            return "SmartTech.MailBebest.Cmd." + Convert.ToHexString(
                System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(sid)))[..16];
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        VelopackApp.Build().OnBeforeUninstallFastCallback(_ => DesktopOptions.Uninstall()).Run();
        var app = new Application();
#if DEBUG
        if (args.Length == 2 && args[0] == "--test") return Smoke.Run(app, args[1]);
#endif
        EnsurePerUserProtocolAndShortcuts();

        string cmdArg = string.Join(" ", args ?? []).Trim();
        using var instance = new Mutex(true, @"Local\SmartTech.MailBebest", out bool first);
        using var wake = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\SmartTech.MailBebest.Show");
        if (!first) {
            if (cmdArg.Length > 0) SendPipeCommand(cmdArg);
            wake.Set();
            return 0;
        }

        using var api = new MailApi(new Vault(Data));
        var window = new MainWindow(api, testing: false, launchArg: cmdArg);
        using var cts = new CancellationTokenSource();
        StartCommandPipeServer(app, window, cts.Token);
        var waiter = ThreadPool.RegisterWaitForSingleObject(wake, (_, _) => app.Dispatcher.InvokeAsync(window.Restore), null, -1, false);
        try { return app.Run(window); }
        finally {
            cts.Cancel();
            waiter.Unregister(null);
        }
    }

    static void SendPipeCommand(string cmdArg)
    {
        try {
            using var pipe = new NamedPipeClientStream(".", PipeName, PipeDirection.Out);
            pipe.Connect(1200);
            byte[] bytes = Encoding.UTF8.GetBytes(cmdArg);
            pipe.Write(bytes, 0, bytes.Length);
            pipe.Flush();
        } catch { /* ignore if pipe busy */ }
    }

    static void StartCommandPipeServer(Application app, MainWindow window, CancellationToken ct)
    {
        _ = System.Threading.Tasks.Task.Run(async () => {
            while (!ct.IsCancellationRequested) {
                try {
                    using var server = new NamedPipeServerStream(PipeName, PipeDirection.In, 2,
                        PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                    await server.WaitForConnectionAsync(ct);
                    using var sr = new StreamReader(server, Encoding.UTF8);
                    string cmd = (await sr.ReadToEndAsync(ct)).Trim();
                    await app.Dispatcher.InvokeAsync(() => window.HandleLaunchArgument(cmd));
                } catch (OperationCanceledException) {
                    break;
                } catch {
                    await System.Threading.Tasks.Task.Delay(250, ct).ConfigureAwait(false);
                }
            }
        }, ct);
    }

    static void EnsurePerUserProtocolAndShortcuts()
    {
        string? exe = Environment.ProcessPath;
        if (string.IsNullOrWhiteSpace(exe) || !File.Exists(exe)) return;
        try {
            using var key = Registry.CurrentUser.CreateSubKey(@"Software\Classes\mailbebest");
            key.SetValue("", "URL:Mail Bebest Protocol");
            key.SetValue("URL Protocol", "");
            using var iconKey = key.CreateSubKey("DefaultIcon");
            iconKey.SetValue("", $"\"{exe}\",0");
            using var cmdKey = key.CreateSubKey(@"shell\open\command");
            cmdKey.SetValue("", $"\"{exe}\" \"%1\"");
        } catch { /* ignore registry restriction */ }

        try {
            string programsDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Smart Tech");
            Directory.CreateDirectory(programsDir);
            string pmShortcut = Path.Combine(programsDir, "Smart Tech PM.lnk");
            if (!File.Exists(pmShortcut)) {
                var shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType != null) {
                    dynamic shell = Activator.CreateInstance(shellType)!;
                    dynamic lnk = shell.CreateShortcut(pmShortcut);
                    lnk.TargetPath = exe;
                    lnk.Arguments = "--pm";
                    lnk.Description = "Smart Tech PM (Bebest)";
                    lnk.IconLocation = exe + ",0";
                    lnk.WorkingDirectory = Path.GetDirectoryName(exe) ?? "";
                    lnk.Save();
                }
            }
        } catch { /* non-fatal on restricted environments */ }
    }
}
