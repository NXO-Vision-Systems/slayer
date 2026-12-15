/**
 * Slayer.app — native Mac window around the Slayer web app.
 *
 * On launch it reuses a Slayer server already running on SlayerPort, or starts
 * `node server.js` in SlayerProjectDir (both set in Info.plist) and stops it on quit.
 * Server output goes to ~/Library/Logs/Slayer/server.log.
 *
 * Build: macapp/build.sh
 */

import Cocoa
import WebKit
import UniformTypeIdentifiers

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let port = Bundle.main.object(forInfoDictionaryKey: "SlayerPort") as? Int ?? 3000
    let projectDir = Bundle.main.object(forInfoDictionaryKey: "SlayerProjectDir") as? String ?? ""
    lazy var baseURL = URL(string: "http://localhost:\(port)/")!
    let logURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Slayer/server.log")
    let clipsDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads/SaaS_Slayer_Clips")

    var window: NSWindow!
    var webView: WKWebView!
    var statusLabel: NSTextField!
    var server: Process?            // only set when this app started the server
    var quitting = false
    var downloadTargets: [ObjectIdentifier: URL] = [:]

    // ─── LIFECYCLE ──────────────────────────────────────────

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        buildWindow()
        NSApp.activate(ignoringOtherApps: true)

        isServerUp { up in
            if up {
                self.loadUI()
            } else {
                self.startServer()
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        guard let server, server.isRunning, !quitting else { return .terminateNow }
        fetchJob { status in
            if status == "running" {
                let alert = NSAlert()
                alert.messageText = "A clip job is still running"
                alert.informativeText = "Quitting Slayer cancels it."
                alert.addButton(withTitle: "Quit Anyway")
                alert.addButton(withTitle: "Keep Running")
                if alert.runModal() != .alertFirstButtonReturn {
                    app.reply(toApplicationShouldTerminate: false)
                    return
                }
            }
            self.quitting = true
            self.stopServer(cancelJob: status == "running") {
                app.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    // ─── SERVER ─────────────────────────────────────────────

    func startServer() {
        setStatus("Starting Slayer…")
        try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
        let log = try? FileHandle(forWritingTo: logURL)

        // Apps opened from Finder get a bare PATH; node, ffmpeg and npx live in the user's shell PATH.
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = loginShellPath()
        env["PORT"] = String(port)

        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "server.js"]
        p.currentDirectoryURL = URL(fileURLWithPath: projectDir)   // dotenv reads .env from cwd
        p.environment = env
        p.standardOutput = log
        p.standardError = log
        p.terminationHandler = { proc in
            DispatchQueue.main.async { self.serverExited(proc.terminationStatus) }
        }
        do {
            try p.run()
        } catch {
            fail("Couldn't start the server: \(error.localizedDescription)")
            return
        }
        server = p
        waitForServer(deadline: Date().addingTimeInterval(45))
    }

    func waitForServer(deadline: Date) {
        isServerUp { up in
            if up { return self.loadUI() }
            guard self.server?.isRunning == true else { return }   // serverExited reports it
            if Date() > deadline { return self.fail("The server didn't respond within 45 seconds.") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.waitForServer(deadline: deadline) }
        }
    }

    func serverExited(_ code: Int32) {
        server = nil
        if quitting { return }
        fail("The Slayer server stopped (exit code \(code)).")
    }

    func stopServer(cancelJob: Bool, then done: @escaping () -> Void) {
        let finish = {
            guard let p = self.server, p.isRunning else { return done() }
            p.terminate()
            DispatchQueue.global().async {
                let deadline = Date().addingTimeInterval(3)
                while p.isRunning && Date() < deadline { usleep(50_000) }
                if p.isRunning { kill(p.processIdentifier, SIGKILL) }
                DispatchQueue.main.async(execute: done)
            }
        }
        guard cancelJob else { return finish() }
        var req = URLRequest(url: baseURL.appendingPathComponent("api/jobs/current/cancel"), timeoutInterval: 3)
        req.httpMethod = "POST"
        URLSession.shared.dataTask(with: req) { _, _, _ in DispatchQueue.main.async(execute: finish) }.resume()
    }

    func isServerUp(_ done: @escaping (Bool) -> Void) {
        let req = URLRequest(url: baseURL.appendingPathComponent("api/jobs/current"), timeoutInterval: 1)
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
                && (try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any])?.keys.contains("job") == true
            DispatchQueue.main.async { done(ok) }
        }.resume()
    }

    func fetchJob(_ done: @escaping (String?) -> Void) {
        let req = URLRequest(url: baseURL.appendingPathComponent("api/jobs/current"), timeoutInterval: 2)
        URLSession.shared.dataTask(with: req) { data, _, _ in
            let json = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any]
            let status = (json?["job"] as? [String: Any])?["status"] as? String
            DispatchQueue.main.async { done(status) }
        }.resume()
    }

    func loginShellPath() -> String {
        let fallback = ["\(NSHomeDirectory())/.local/bin", "/opt/homebrew/bin", "/usr/local/bin",
                        "/usr/bin", "/bin", "/usr/sbin", "/sbin"].joined(separator: ":")
        let p = Process()
        let out = Pipe()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-l", "-c", "printf %s \"$PATH\""]
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return fallback }
        let deadline = Date().addingTimeInterval(5)
        while p.isRunning && Date() < deadline { usleep(20_000) }
        if p.isRunning { p.terminate(); return fallback }
        let path = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        return path.isEmpty ? fallback : "\(path):\(fallback)"
    }

    // ─── WINDOW ─────────────────────────────────────────────

    func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Slayer"
        window.appearance = NSAppearance(named: .darkAqua)
        window.titlebarAppearsTransparent = true
        window.backgroundColor = .black
        window.minSize = NSSize(width: 820, height: 560)
        window.center()
        window.setFrameAutosaveName("SlayerMain")

        let config = WKWebViewConfiguration()
        config.preferences.isElementFullscreenEnabled = true   // fullscreen clip previews
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.underPageBackgroundColor = .black
        webView.isHidden = true
        webView.autoresizingMask = [.width, .height]

        statusLabel = NSTextField(labelWithString: "")
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.font = .systemFont(ofSize: 15, weight: .medium)
        statusLabel.alignment = .center
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        let content = NSView()
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor.black.cgColor
        webView.frame = content.bounds
        content.addSubview(webView)
        content.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            statusLabel.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            statusLabel.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, constant: -48),
        ])
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
    }

    func setStatus(_ text: String) {
        statusLabel.stringValue = text
        statusLabel.isHidden = false
    }

    func loadUI() {
        setStatus("Loading…")
        webView.load(URLRequest(url: baseURL))
    }

    func fail(_ message: String) {
        setStatus("")
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "Slayer couldn't start"
        alert.informativeText = "\(message)\n\nDetails are in the server log."
        alert.addButton(withTitle: "Open Log")
        alert.addButton(withTitle: "Quit")
        if alert.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.open(logURL) }
        quitting = true
        stopServer(cancelJob: false) { NSApp.terminate(nil) }
    }

    // ─── MENU ───────────────────────────────────────────────

    func buildMenu() {
        let main = NSMenu()

        let app = NSMenu()
        app.addItem(withTitle: "About Slayer", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Slayer", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit Slayer", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = NSMenu(title: "File")
        file.addItem(withTitle: "Open Clips Folder", action: #selector(openClipsFolder), keyEquivalent: "O")
        file.addItem(withTitle: "Show Server Log", action: #selector(openLog), keyEquivalent: "")
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        // Without an Edit menu, ⌘V doesn't paste into the link box.
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let view = NSMenu(title: "View")
        view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
        view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
            .keyEquivalentModifierMask = [.command, .control]

        let win = NSMenu(title: "Window")
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        NSApp.windowsMenu = win

        for sub in [app, file, edit, view, win] {
            let item = NSMenuItem()
            item.submenu = sub
            main.addItem(item)
        }
        NSApp.mainMenu = main
    }

    @objc func openClipsFolder() {
        try? FileManager.default.createDirectory(at: clipsDir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(clipsDir)
    }

    @objc func openLog() { NSWorkspace.shared.open(logURL) }

    @objc func reload() { webView.reload() }

    // ─── WEB VIEW ───────────────────────────────────────────

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        statusLabel.isHidden = true
        webView.isHidden = false
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { return decisionHandler(.download) }
        // Links that leave the app (YouTube etc.) open in the default browser.
        if let url = action.request.url, action.navigationType == .linkActivated,
           url.host != baseURL.host || url.port != baseURL.port {
            NSWorkspace.shared.open(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    // target="_blank" / window.open → default browser
    func webView(_ webView: WKWebView, createWebViewWith config: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    // <input type="file"> needs a native picker or the upload button does nothing.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.allowedContentTypes = [.movie]
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    // ─── DOWNLOADS ──────────────────────────────────────────

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let name = suggestedFilename as NSString
        var dest = downloads.appendingPathComponent(suggestedFilename)
        var n = 2
        while FileManager.default.fileExists(atPath: dest.path) {
            dest = downloads.appendingPathComponent("\(name.deletingPathExtension) \(n).\(name.pathExtension)")
            n += 1
        }
        downloadTargets[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let dest = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) {
            NSWorkspace.shared.activateFileViewerSelecting([dest])
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadTargets.removeValue(forKey: ObjectIdentifier(download))
        NSAlert(error: error).beginSheetModal(for: window)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
