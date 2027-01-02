using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace MailBebest;

public partial class MainWindow
{
    const string PmHome = "https://bebest.am/";
    WebView2? pm;
    bool initializingPm, disposedPm;
    Task<CoreWebView2Environment>? environment;

    internal static bool IsPmUri(Uri uri) =>
        uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort &&
        uri.IdnHost == "bebest.am" && uri.UserInfo.Length == 0;

    void PmTabClick(object sender, RoutedEventArgs e) => ShowSection(true);
    void MailTabClick(object sender, RoutedEventArgs e) => ShowSection(false);
    async void PmReloadClick(object sender, RoutedEventArgs e) => await LoadPm(true);

    internal void ShowSection(bool projects)
    {
        PmPanel.Visibility = PmReload.Visibility = projects ? Visibility.Visible : Visibility.Collapsed;
        MailPanel.Visibility = projects ? Visibility.Collapsed : Visibility.Visible;
        if (projects) PmTab.SetResourceReference(BackgroundProperty, "AccentSoftBrush");
        else PmTab.Background = Brushes.Transparent;
        if (!projects) MailTab.SetResourceReference(BackgroundProperty, "AccentSoftBrush");
        else MailTab.Background = Brushes.Transparent;
        if (projects && IsLoaded && !testing && Suite.IsVisible) _ = LoadPm();
    }

    Task<CoreWebView2Environment> EnvironmentForPm()
    {
        new Vault(Program.Data).Prepare();
        return environment ??= CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.Data, "PMProfile"));
    }

    static void External(Uri uri)
    {
        if (uri.Scheme != Uri.UriSchemeHttps || uri.UserInfo.Length != 0) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch { /* Browser not configured. */ }
    }

    static void Configure(CoreWebView2 core, Uri? callback = null)
    {
        core.Settings.UserAgent += " BebestPM-Desktop/" + typeof(MainWindow).Assembly.GetName().Version?.ToString(2);
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsReputationCheckingRequired = true;
        core.ServerCertificateErrorDetected += (_, e) => e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        core.PermissionRequested += (_, e) => {
            if (callback != null || !Uri.TryCreate(e.Uri, UriKind.Absolute, out var origin) || !IsPmUri(origin))
                e.State = CoreWebView2PermissionState.Deny;
        };
        if (callback != null) core.DownloadStarting += (_, e) => e.Cancel = true;
        core.NavigationStarting += (_, e) => {
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var dest)) { e.Cancel = true; return; }
            if (IsPmUri(dest)) return;
            if (callback != null && dest.GetLeftPart(UriPartial.Path) == callback.AbsoluteUri) return;
            e.Cancel = true;
            if (e.IsUserInitiated && callback == null) External(dest);
        };
        core.NewWindowRequested += (_, e) => {
            e.Handled = true;
            if (callback != null || !e.IsUserInitiated || !Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)) return;
            if (IsPmUri(uri)) core.Navigate(uri.AbsoluteUri);
            else External(uri);
        };
    }

    internal async Task LoadPm(bool reload = false)
    {
        if (initializingPm || disposedPm || testing) return;
        if (pm?.CoreWebView2 != null && !reload) return;
        initializingPm = true;
        PmRetry.Visibility = Visibility.Collapsed;
        PmStatus.Text = Ui.T("connecting");
        try {
            var env = await EnvironmentForPm();
            if (disposedPm) return;
            if (pm != null) { PmHost.Children.Remove(pm); pm.Dispose(); }
            var browser = pm = new WebView2();
            PmHost.Children.Add(browser);
            await browser.EnsureCoreWebView2Async(env);
            if (disposedPm) return;
            Configure(browser.CoreWebView2);
            browser.NavigationCompleted += (_, e) => {
                if (pm != browser || e.IsSuccess || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
                browser.Visibility = Visibility.Collapsed;
                PmStatus.Text = Ui.T("couldNotConnectToBebestAm");
                PmRetry.Visibility = Visibility.Visible;
            };
            browser.CoreWebView2.Navigate(PmHome);
        } catch {
            environment = null;
            if (pm != null) { PmHost.Children.Remove(pm); pm.Dispose(); pm = null; }
            PmStatus.Text = Ui.T("checkYourMicrosoftEdgeWebview2Runtime");
            PmRetry.Visibility = Visibility.Visible;
        } finally { initializingPm = false; }
    }

    // The consent screen shares the PM profile. Mail receives a one-time code, never a copy of the cookies.
    async Task LoginInsidePm(CancellationToken ct)
    {
        if (testing) { await api.LoginWithBrowserAsync(Remember.IsChecked == true, null, ct); return; }
        var env = await EnvironmentForPm();
        ct.ThrowIfCancellationRequested();
        using var view = new WebView2();
        var dialog = new Window {
            Title = "Bebest PM  ·  Mail Bebest", Owner = this, Content = view,
            Width = Math.Min(1024, ActualWidth), Height = Math.Min(760, ActualHeight),
            WindowStartupLocation = WindowStartupLocation.CenterOwner, ShowInTaskbar = false
        };
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(ct);
        dialog.Closed += (_, _) => cancel.Cancel();
        IsEnabled = false;
        try {
            dialog.Show();
            await view.EnsureCoreWebView2Async(env);
            cancel.Token.ThrowIfCancellationRequested();
            await api.LoginWithBrowserAsync(Remember.IsChecked == true, address => {
                var uri = new Uri(address);
                if (!IsPmUri(uri)) throw new InvalidOperationException();
                var redirect = uri.Fragment.Split("redirect_uri=", 2)[1].Split('&')[0];
                var callback = new Uri(Uri.UnescapeDataString(redirect));
                if (callback.Scheme != Uri.UriSchemeHttp || callback.Host != "127.0.0.1" ||
                    callback.AbsolutePath != "/callback") throw new InvalidOperationException();
                Configure(view.CoreWebView2, callback);
                view.CoreWebView2.Navigate(address);
            }, cancel.Token);
        } finally {
            if (dialog.IsVisible) dialog.Close();
            IsEnabled = true;
            Activate();
        }
    }

#if DEBUG
    internal async Task TestEmbeddedPm(string output)
    {
        if (!testing) throw new InvalidOperationException();
        ShowSection(true);
        using var browser = new WebView2();
        PmHost.Children.Add(browser);
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(output, "test-browser"));
        await browser.EnsureCoreWebView2Async(env);
        var core = browser.CoreWebView2;
        Configure(core);
        if (!core.Settings.IsReputationCheckingRequired || core.Settings.AreHostObjectsAllowed ||
            core.Settings.IsWebMessageEnabled || core.Settings.IsPasswordAutosaveEnabled)
            throw new Exception("Unexpected WebView security settings");
        var done = new TaskCompletionSource<bool>();
        core.NavigationCompleted += (_, e) => done.TrySetResult(e.IsSuccess);
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) => {
            var html = "<!doctype html><title>PM offline test</title><h1>Bebest PM</h1>";
            e.Response = env.CreateWebResourceResponse(new MemoryStream(System.Text.Encoding.UTF8.GetBytes(html)), 200,
                "OK", "Content-Type: text/html");
        };
        core.Navigate(PmHome);
        if (!await done.Task.WaitAsync(TimeSpan.FromSeconds(15)) || core.DocumentTitle != "PM offline test")
            throw new Exception("PM test host");
        ShowSection(false);
        ShowSection(true);
        if (!PmPanel.IsVisible || core.DocumentTitle != "PM offline test") throw new Exception("PM state lost");
        PmHost.Children.Remove(browser);
        ShowSection(false);
    }
#endif

    void DisposePm()
    {
        disposedPm = true;
        pm?.Dispose();
        pm = null;
    }
}
