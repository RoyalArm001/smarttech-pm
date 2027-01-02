import Cocoa
import WebKit

private let appOrigin = "https://bebest.am"
private let allowedHosts: Set<String> = ["bebest.am", "www.bebest.am"]
private let pmUrl = URL(string: appOrigin + "/")!
private let mailUrl = URL(string: appOrigin + "/mail")!

private func readAppVersion() -> String {
    if let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String, !v.isEmpty {
        return v
    }
    return "2.8"
}

private func isAllowedAppUrl(_ url: URL?) -> Bool {
    guard let url = url else { return false }
    guard let scheme = url.scheme?.lowercased(), scheme == "https" else { return false }
    guard let host = url.host?.lowercased(), allowedHosts.contains(host) else { return false }
    return true
}

final class BebestMacDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var switcher: NSSegmentedControl!
    private var activeTab: Int = 0
    private var pendingDownloadDestinations: [ObjectIdentifier: URL] = [:]

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()

        let version = readAppVersion()
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = WKWebsiteDataStore.default()
        cfg.applicationNameForUserAgent = "BebestPM-macOS/\(version)"
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false

        let frame = NSRect(x: 0, y: 0, width: 1280, height: 840)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Bebest PM"
        window.minSize = NSSize(width: 920, height: 620)
        window.center()
        window.delegate = self

        let header = NSView()
        header.translatesAutoresizingMaskIntoConstraints = false

        switcher = NSSegmentedControl(labels: ["Bebest PM", "Mail Bebest"], trackingMode: .selectOne, target: self, action: #selector(onTabChanged(_:)))
        switcher.selectedSegment = 0
        switcher.translatesAutoresizingMaskIntoConstraints = false

        let reloadBtn = NSButton(title: "↻", target: self, action: #selector(onReload(_:)))
        reloadBtn.bezelStyle = .rounded
        reloadBtn.toolTip = "Reload"
        reloadBtn.translatesAutoresizingMaskIntoConstraints = false

        header.addSubview(switcher)
        header.addSubview(reloadBtn)

        let divider = NSBox()
        divider.boxType = .separator
        divider.translatesAutoresizingMaskIntoConstraints = false

        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true

        let content = NSView()
        content.addSubview(header)
        content.addSubview(divider)
        content.addSubview(webView)
        window.contentView = content

        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: content.topAnchor),
            header.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            header.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            header.heightAnchor.constraint(equalToConstant: 40),

            switcher.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 12),
            switcher.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            reloadBtn.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -12),
            reloadBtn.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            divider.topAnchor.constraint(equalTo: header.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: content.trailingAnchor),

            webView.topAnchor.constraint(equalTo: divider.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: content.bottomAnchor)
        ])

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        webView.load(URLRequest(url: pmUrl))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    @objc private func onTabChanged(_ sender: NSSegmentedControl) {
        let idx = sender.selectedSegment
        activeTab = idx == 1 ? 1 : 0
        let target = activeTab == 1 ? mailUrl : pmUrl
        window.title = activeTab == 1 ? "Mail Bebest" : "Bebest PM"
        webView.load(URLRequest(url: target))
    }

    @objc private func onReload(_ sender: Any?) {
        webView.reload()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if isAllowedAppUrl(url) {
            if url.path.hasPrefix("/mail") {
                activeTab = 1
                switcher.selectedSegment = 1
                window.title = "Mail Bebest"
            } else if activeTab != 0 && navigationAction.navigationType == .linkActivated {
                activeTab = 0
                switcher.selectedSegment = 0
                window.title = "Bebest PM"
            }
            if #available(macOS 11.3, *), navigationAction.shouldPerformDownload {
                decisionHandler(.download)
                return
            }
            decisionHandler(.allow)
            return
        }
        if url.scheme?.lowercased() == "https" || url.scheme?.lowercased() == "mailto" {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if !navigationResponse.canShowMIMEType, #available(macOS 11.3, *) {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isAllowedAppUrl(url) {
                webView.load(URLRequest(url: url))
            } else if url.scheme?.lowercased() == "https" || url.scheme?.lowercased() == "mailto" {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    @available(macOS 11.3, *)
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    @available(macOS 11.3, *)
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    @available(macOS 11.3, *)
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let cleanName = URL(fileURLWithPath: suggestedFilename.isEmpty ? "download" : suggestedFilename).lastPathComponent
        let downloadsDir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
        let panel = NSSavePanel()
        panel.directoryURL = downloadsDir
        panel.nameFieldStringValue = cleanName
        panel.beginSheetModal(for: window) { result in
            if result == .OK, let dest = panel.url {
                self.pendingDownloadDestinations[ObjectIdentifier(download)] = dest
                completionHandler(dest)
            } else {
                completionHandler(nil)
            }
        }
    }

    @available(macOS 11.3, *)
    func downloadDidFinish(_ download: WKDownload) {
        let id = ObjectIdentifier(download)
        if let dest = pendingDownloadDestinations.removeValue(forKey: id) {
            NSWorkspace.shared.activateFileViewerSelecting([dest])
        }
    }

    @available(macOS 11.3, *)
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        pendingDownloadDestinations.removeValue(forKey: ObjectIdentifier(download))
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Bebest PM", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = BebestMacDelegate()
app.delegate = delegate
app.run()
