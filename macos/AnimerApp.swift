import Cocoa
import Darwin
import UserNotifications
import WebKit

/// URL & IP/DNS SSRF validator mirroring backend src/utils/ssrf.js for the offscreen WKWebView sniffer.
enum SnifferUrlGuard {
    static func normalizeHost(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.hasPrefix("[") && s.hasSuffix("]") && s.count >= 2 {
            s = String(s.dropFirst().dropLast())
        }
        if let zoneIdx = s.firstIndex(of: "%") {
            s = String(s[..<zoneIdx])
        }
        while s.hasSuffix(".") {
            s.removeLast()
        }
        return s
    }

    static func isPrivateIpv4Octets(_ a: UInt32, _ b: UInt32, _ c: UInt32, _ d: UInt32) -> Bool {
        if a == 0 { return true } // 0.0.0.0/8
        if a == 10 { return true } // 10.0.0.0/8 (RFC1918)
        if a == 100 && b >= 64 && b <= 127 { return true } // 100.64.0.0/10 (CGNAT / Tailscale)
        if a == 127 { return true } // 127.0.0.0/8 (loopback)
        if a == 169 && b == 254 { return true } // 169.254.0.0/16 (link-local & cloud metadata)
        if a == 172 && b >= 16 && b <= 31 { return true } // 172.16.0.0/12 (RFC1918)
        if a == 192 && b == 0 && (c == 0 || c == 2) { return true } // 192.0.0.0/24, 192.0.2.0/24
        if a == 192 && b == 168 { return true } // 192.168.0.0/16 (RFC1918)
        if a == 198 && (b == 18 || b == 19) { return true } // 198.18.0.0/15 (benchmarking)
        if a >= 224 { return true } // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
        _ = d
        return false
    }

    static func parseIpv4Octets(_ host: String) -> (UInt32, UInt32, UInt32, UInt32)? {
        var addr = in_addr()
        guard inet_aton(host, &addr) != 0 else { return nil }
        let ip = UInt32(bigEndian: addr.s_addr)
        return ((ip >> 24) & 0xff, (ip >> 16) & 0xff, (ip >> 8) & 0xff, ip & 0xff)
    }

    static func parseIpv6Bytes(_ host: String) -> [UInt8]? {
        var addr6 = in6_addr()
        guard inet_pton(AF_INET6, host, &addr6) == 1 else { return nil }
        return withUnsafeBytes(of: &addr6) { Array($0) }
    }

    static func isPrivateIpv6Bytes(_ b: [UInt8]) -> Bool {
        guard b.count == 16 else { return true }
        let allZero = b.allSatisfy { $0 == 0 }
        if allZero { return true } // ::
        let prefix15Zero = b[0..<15].allSatisfy { $0 == 0 }
        if prefix15Zero && b[15] == 1 { return true } // ::1

        // ::ffff:0:0/96 (IPv4-mapped IPv6)
        let prefix10Zero = b[0..<10].allSatisfy { $0 == 0 }
        if prefix10Zero && b[10] == 0xff && b[11] == 0xff {
            return isPrivateIpv4Octets(UInt32(b[12]), UInt32(b[13]), UInt32(b[14]), UInt32(b[15]))
        }
        // ::a.b.c.d (IPv4-compatible IPv6)
        if b[0..<12].allSatisfy({ $0 == 0 }) {
            return isPrivateIpv4Octets(UInt32(b[12]), UInt32(b[13]), UInt32(b[14]), UInt32(b[15]))
        }
        // 64:ff9b::/96 (NAT64 well-known prefix)
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4..<12].allSatisfy({ $0 == 0 }) {
            return isPrivateIpv4Octets(UInt32(b[12]), UInt32(b[13]), UInt32(b[14]), UInt32(b[15]))
        }

        if (b[0] & 0xfe) == 0xfc { return true } // fc00::/7 ULA private
        if b[0] == 0xfe && (b[1] & 0xc0) == 0x80 { return true } // fe80::/10 link-local
        if b[0] == 0xff { return true } // ff00::/8 multicast
        return false
    }

    static func isIpLiteral(_ rawHost: String) -> Bool {
        let clean = normalizeHost(rawHost)
        guard !clean.isEmpty else { return false }
        return parseIpv4Octets(clean) != nil || parseIpv6Bytes(clean) != nil
    }

    static func isBlockedHostname(_ rawHost: String) -> Bool {
        let clean = normalizeHost(rawHost)
        if clean.isEmpty { return true }
        if clean == "localhost"
            || clean.hasSuffix(".localhost")
            || clean.hasSuffix(".local")
            || clean.hasSuffix(".internal")
            || clean == "metadata"
            || clean == "instance-data"
            || clean == "metadata.google.internal"
            || clean == "ip6-localhost"
            || clean == "ip6-loopback" {
            return true
        }
        if let v4 = parseIpv4Octets(clean) {
            return isPrivateIpv4Octets(v4.0, v4.1, v4.2, v4.3)
        }
        if let v6 = parseIpv6Bytes(clean) {
            return isPrivateIpv6Bytes(v6)
        }
        return false
    }

    static func isSafeUrlSync(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return false
        }
        guard let host = url.host, !host.isEmpty else {
            return false
        }
        return !isBlockedHostname(host)
    }

    static func resolvesToPrivateIp(_ rawHost: String) -> Bool {
        let clean = normalizeHost(rawHost)
        if isBlockedHostname(clean) { return true }
        if isIpLiteral(clean) { return false }

        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var res: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(clean, nil, &hints, &res) == 0, let head = res else {
            return false
        }
        defer { freeaddrinfo(head) }

        var ptr: UnsafeMutablePointer<addrinfo>? = head
        while let cur = ptr {
            if let sa = cur.pointee.ai_addr {
                if cur.pointee.ai_family == AF_INET {
                    let sin = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                    let ip = UInt32(bigEndian: sin.sin_addr.s_addr)
                    if isPrivateIpv4Octets((ip >> 24) & 0xff, (ip >> 16) & 0xff, (ip >> 8) & 0xff, ip & 0xff) {
                        return true
                    }
                } else if cur.pointee.ai_family == AF_INET6 {
                    var sin6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
                    let bytes = withUnsafeBytes(of: &sin6.sin6_addr) { Array($0) }
                    if isPrivateIpv6Bytes(bytes) {
                        return true
                    }
                }
            }
            ptr = cur.pointee.ai_next
        }
        return false
    }
}

/// Isolated navigation & UI delegate for the offscreen sniffer WKWebView.
/// Enforces SSRF validation on every navigation/redirect, blocks downloads/popups/dialogs/file pickers/media capture.
final class SnifferWebViewDelegate: NSObject, WKNavigationDelegate, WKUIDelegate {
    private let maxNavigations = 15
    private var navigationCount = 0
    private let validateUrlAsync: (URL, @escaping (Bool) -> Void) -> Void
    private let onBlocked: (String) -> Void
    private let onDirectMediaUrl: (String) -> Void
    private let mediaUrlRegex = try? NSRegularExpression(
        pattern: #"\.(m3u8|mp4|m4v|webm)(\?|$|#)"#,
        options: [.caseInsensitive]
    )

    init(
        validateUrlAsync: @escaping (URL, @escaping (Bool) -> Void) -> Void,
        onBlocked: @escaping (String) -> Void,
        onDirectMediaUrl: @escaping (String) -> Void
    ) {
        self.validateUrlAsync = validateUrlAsync
        self.onBlocked = onBlocked
        self.onDirectMediaUrl = onDirectMediaUrl
    }

    private func isMediaUrlString(_ str: String) -> Bool {
        guard let re = mediaUrlRegex else { return false }
        let range = NSRange(str.startIndex..<str.endIndex, in: str)
        return re.firstMatch(in: str, options: [], range: range) != nil
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            onBlocked("Blocked download navigation in offscreen sniffer")
            decisionHandler(.cancel)
            return
        }
        navigationCount += 1
        if navigationCount > maxNavigations {
            onBlocked("Blocked excessive redirects (\(navigationCount)) in offscreen sniffer")
            decisionHandler(.cancel)
            return
        }
        guard let url = navigationAction.request.url, SnifferUrlGuard.isSafeUrlSync(url) else {
            onBlocked("Blocked unsafe sniffer navigation URL: \(navigationAction.request.url?.absoluteString ?? "nil")")
            decisionHandler(.cancel)
            return
        }
        validateUrlAsync(url) { [weak self] isSafe in
            if !isSafe {
                self?.onBlocked("Blocked sniffer navigation resolving to private IP: \(url.host ?? url.absoluteString)")
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if let respUrl = navigationResponse.response.url {
            if !SnifferUrlGuard.isSafeUrlSync(respUrl) {
                onBlocked("Blocked unsafe sniffer response URL: \(respUrl.absoluteString)")
                decisionHandler(.cancel)
                return
            }
            if !navigationResponse.canShowMIMEType {
                let raw = respUrl.absoluteString
                if isMediaUrlString(raw) {
                    onDirectMediaUrl(raw)
                }
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Strictly forbid popup windows or opening external browser from offscreen sniffer
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        completionHandler()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(false)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        completionHandler(nil)
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        completionHandler(nil)
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }
}

final class AnimerAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var serverProcess: Process?
    private var snifferWebView: WKWebView?
    private var snifferDelegate: SnifferWebViewDelegate?
    private var snifferRequestId: String?
    private var snifferTimeout: DispatchWorkItem?
    private let snifferDnsLock = NSLock()
    private var snifferDnsCache: [String: (safe: Bool, expiresAt: Date)] = [:]
    private var activityToken: NSObjectProtocol?
    private var isAlwaysOnTop: Bool = false
    private var pinMenuItem: NSMenuItem?
    private var isShuttingDown: Bool = false
    private var hasLoadedMainUI: Bool = false
    private var activeNodeBin: String?
    private var activeAppDir: String?
    private var activeServerJs: String?
    private var crashRestartCount: Int = 0
    private var lastCrashTime: Date?
    private var pendingRestartWork: DispatchWorkItem?
    private var healthWatchdogTimer: DispatchSourceTimer?
    private var swipeMonitor: Any?
    private var isWakeProbeInFlight: Bool = false
    private var pendingNotificationPayload: [String: Any]?
    private let preferredPort: Int = Int(ProcessInfo.processInfo.environment["ANIMER_PORT"] ?? "4820") ?? 4820
    private var port: Int = Int(ProcessInfo.processInfo.environment["ANIMER_PORT"] ?? "4820") ?? 4820
    private var portRetryCount: Int = 0
    private let backendStderrLock = NSLock()
    private var backendStderrText: String = ""
    private let nativeLogLock = NSLock()
    private let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private lazy var localSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:]
        cfg.timeoutIntervalForRequest = 3
        cfg.timeoutIntervalForResource = 5
        return URLSession(configuration: cfg)
    }()

    private var notificationCenter: UNUserNotificationCenter? {
        guard let bundleId = Bundle.main.bundleIdentifier,
              !bundleId.isEmpty,
              Bundle.main.bundleURL.pathExtension == "app" else {
            return nil
        }
        return UNUserNotificationCenter.current()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        notificationCenter?.delegate = self
        activityToken = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep],
            reason: "Animer local streaming proxy and video playback"
        )
        setupMenuBar()
        setupWindow()
        setupNativeGesturesAndWakeObserver()
        startBackendAndLoad()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            window?.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        isShuttingDown = true
        pendingRestartWork?.cancel()
        pendingRestartWork = nil
        stopHealthWatchdog()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        if let monitor = swipeMonitor {
            NSEvent.removeMonitor(monitor)
            swipeMonitor = nil
        }
        appendNativeLog(level: "INFO", message: "Animer.app terminating gracefully")
        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
        teardownSniffer()
        terminateServerProcess()
    }

    private func nativeLogFilePath() -> String {
        let baseDir: String
        if let envData = ProcessInfo.processInfo.environment["ANIMER_DATA_DIR"], !envData.isEmpty {
            baseDir = envData
        } else {
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            baseDir = (home as NSString).appendingPathComponent("Library/Application Support/Animer")
        }
        return ((baseDir as NSString).appendingPathComponent("logs") as NSString).appendingPathComponent("animer.log")
    }

    private func appendNativeLog(level: String, message: String) {
        nativeLogLock.lock()
        defer { nativeLogLock.unlock() }
        let logPath = nativeLogFilePath()
        let logDir = (logPath as NSString).deletingLastPathComponent
        let fm = FileManager.default
        do {
            try fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)
            if let attrs = try? fm.attributesOfItem(atPath: logPath),
               let fileSize = attrs[.size] as? NSNumber,
               fileSize.intValue > 2 * 1024 * 1024 {
                let archive2 = "\(logPath).2"
                let archive1 = "\(logPath).1"
                if fm.fileExists(atPath: archive2) { try? fm.removeItem(atPath: archive2) }
                if fm.fileExists(atPath: archive1) { try? fm.moveItem(atPath: archive1, toPath: archive2) }
                try? fm.moveItem(atPath: logPath, toPath: archive1)
            }
            let ts = isoFormatter.string(from: Date())
            let cleanMsg = message.replacingOccurrences(of: "\r\n", with: " ").replacingOccurrences(of: "\n", with: " ")
            let line = "[\(ts)] [\(level)] [native] \(cleanMsg)\n"
            if let data = line.data(using: .utf8) {
                if fm.fileExists(atPath: logPath) {
                    if let handle = FileHandle(forWritingAtPath: logPath) {
                        defer { try? handle.close() }
                        _ = try? handle.seekToEnd()
                        try? handle.write(contentsOf: data)
                    }
                } else {
                    fm.createFile(atPath: logPath, contents: data)
                }
            }
        } catch {
            // ignore native log I/O errors
        }
    }

    private func stopHealthWatchdog() {
        healthWatchdogTimer?.cancel()
        healthWatchdogTimer = nil
    }

    private func startHealthWatchdog() {
        stopHealthWatchdog()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.main)
        timer.schedule(deadline: .now() + 20.0, repeating: 20.0)
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            if self.isShuttingDown || !self.hasLoadedMainUI || self.pendingRestartWork != nil {
                return
            }
            if let proc = self.serverProcess, proc.isRunning {
                return
            }
            self.appendNativeLog(level: "WARN", message: "Watchdog detected stopped backend process; initiating recovery")
            self.handleUnexpectedBackendExit(exitCode: -1)
        }
        timer.resume()
        healthWatchdogTimer = timer
    }

    private func terminateServerProcess() {
        guard let proc = serverProcess else { return }
        serverProcess = nil
        if proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(1.5)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
        }
    }

    private func setupMenuBar() {
        let mainMenu = NSMenu()

        // App menu
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Animer")
        appMenu.addItem(withTitle: "关于 Animer", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let settingsItem = NSMenuItem(title: "设置…", action: #selector(openSettingsMenu), keyEquivalent: ",")
        settingsItem.target = self
        appMenu.addItem(settingsItem)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Animer", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Animer", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // Edit menu (enables Cmd+C/V/X/A in text inputs)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // View menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        let backItem = NSMenuItem(title: "返回上一页", action: #selector(navigateBackMenu), keyEquivalent: "[")
        backItem.target = self
        viewMenu.addItem(backItem)
        let forwardItem = NSMenuItem(title: "前进下一页", action: #selector(navigateForwardMenu), keyEquivalent: "]")
        forwardItem.target = self
        viewMenu.addItem(forwardItem)
        viewMenu.addItem(.separator())
        let reloadItem = NSMenuItem(title: "重新加载界面", action: #selector(reloadWebView), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        let restartBackendItem = NSMenuItem(title: "重启本地服务", action: #selector(restartBackendManually), keyEquivalent: "r")
        restartBackendItem.keyEquivalentModifierMask = [.command, .option]
        restartBackendItem.target = self
        viewMenu.addItem(restartBackendItem)
        viewMenu.addItem(withTitle: "进入全屏幕", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // Window menu
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "窗口")
        let pinItem = NSMenuItem(title: "窗口置顶", action: #selector(toggleAlwaysOnTopMenu), keyEquivalent: "t")
        pinItem.keyEquivalentModifierMask = [.command, .option]
        pinItem.target = self
        pinMenuItem = pinItem
        winMenu.addItem(pinItem)
        winMenu.addItem(.separator())
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
    }

    private func setupWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1320, height: 840)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Animer"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.backgroundColor = NSColor(red: 0.055, green: 0.059, blue: 0.071, alpha: 1.0)
        window.minSize = NSSize(width: 940, height: 620)
        if !window.setFrameUsingName("AnimerMainWindow") {
            window.center()
        }
        window.setFrameAutosaveName("AnimerMainWindow")

        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.isElementFullscreenEnabled = true
        config.applicationNameForUserAgent = "AnimerMacApp/1.0"
        config.userContentController.add(self, name: "animerSniff")
        config.userContentController.add(self, name: "animerWindow")
        config.userContentController.add(self, name: "animerNotify")
        config.userContentController.add(self, name: "animerClipboard")

        let bridgeSource = #"""
        window.__ANIMER_NATIVE_MACOS__ = true;
        window.__ANIMER_ALWAYS_ON_TOP__ = false;
        window.__ANIMER_SET_ALWAYS_ON_TOP__ = function(enabled) {
          try {
            window.webkit.messageHandlers.animerWindow.postMessage({
              action: 'setAlwaysOnTop',
              value: typeof enabled === 'boolean' ? enabled : !window.__ANIMER_ALWAYS_ON_TOP__
            });
            return true;
          } catch (e) {
            return false;
          }
        };
        window.__ANIMER_NATIVE_PENDING__ = {};
        window.__ANIMER_NATIVE_RESOLVE__ = function(id, payload) {
          var cb = window.__ANIMER_NATIVE_PENDING__[id];
          if (cb) {
            delete window.__ANIMER_NATIVE_PENDING__[id];
            cb(payload);
          }
        };
        window.__ANIMER_NOTIFY_STATUS__ = function() {
          return new Promise(function(resolve) {
            var id = 'ntf_st_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            window.__ANIMER_NATIVE_PENDING__[id] = resolve;
            try {
              window.webkit.messageHandlers.animerNotify.postMessage({ id: id, action: 'getStatus' });
            } catch (e) {
              delete window.__ANIMER_NATIVE_PENDING__[id];
              resolve({ ok: false, status: 'unavailable' });
            }
          });
        };
        window.__ANIMER_NOTIFY_REQUEST__ = function() {
          return new Promise(function(resolve) {
            var id = 'ntf_req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            window.__ANIMER_NATIVE_PENDING__[id] = resolve;
            try {
              window.webkit.messageHandlers.animerNotify.postMessage({ id: id, action: 'requestPermission' });
            } catch (e) {
              delete window.__ANIMER_NATIVE_PENDING__[id];
              resolve({ ok: false, granted: false, status: 'unavailable' });
            }
          });
        };
        window.__ANIMER_NOTIFY__ = function(payload) {
          return new Promise(function(resolve) {
            var id = 'ntf_send_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            window.__ANIMER_NATIVE_PENDING__[id] = resolve;
            try {
              window.webkit.messageHandlers.animerNotify.postMessage({
                id: id,
                action: 'send',
                payload: payload || {}
              });
            } catch (e) {
              delete window.__ANIMER_NATIVE_PENDING__[id];
              resolve({ ok: false, status: 'unavailable' });
            }
          });
        };
        window.__ANIMER_COPY_PNG_BASE64__ = function(base64Png) {
          return new Promise(function(resolve) {
            var id = 'clip_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            window.__ANIMER_NATIVE_PENDING__[id] = resolve;
            try {
              window.webkit.messageHandlers.animerClipboard.postMessage({
                id: id,
                action: 'copyPngBase64',
                base64Png: String(base64Png || '')
              });
            } catch (e) {
              delete window.__ANIMER_NATIVE_PENDING__[id];
              resolve({ ok: false, error: 'native-clipboard-unavailable' });
            }
          });
        };
        window.__ANIMER_SNIFF_PENDING__ = {};
        window.__ANIMER_SNIFF_RESOLVE__ = function(id, url) {
          var cb = window.__ANIMER_SNIFF_PENDING__[id];
          if (cb) {
            delete window.__ANIMER_SNIFF_PENDING__[id];
            cb(url || null);
          }
        };
        window.__ANIMER_SNIFF_STREAM__ = function(pageUrl, headers) {
          return new Promise(function(resolve) {
            var id = 'sniff_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            window.__ANIMER_SNIFF_PENDING__[id] = resolve;
            try {
              window.webkit.messageHandlers.animerSniff.postMessage({
                id: id,
                url: String(pageUrl || ''),
                headers: headers || {}
              });
            } catch (e) {
              delete window.__ANIMER_SNIFF_PENDING__[id];
              resolve(null);
            }
          });
        };
        """#

        let nativeFlagScript = WKUserScript(
            source: bridgeSource,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(nativeFlagScript)

        webView = WKWebView(frame: window.contentView!.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")

        window.contentView?.addSubview(webView)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - Native Offscreen WKWebView Stream Sniffer (for Kazumi useWebview play pages)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "animerWindow",
           let dict = message.body as? [String: Any],
           let action = dict["action"] as? String {
            if action == "setAlwaysOnTop" {
                let nextVal = (dict["value"] as? Bool) ?? !isAlwaysOnTop
                DispatchQueue.main.async { [weak self] in
                    self?.setAlwaysOnTop(nextVal)
                }
                return
            }
            if action == "restartBackend" {
                DispatchQueue.main.async { [weak self] in
                    self?.restartBackendManually()
                }
                return
            }
        }

        if message.name == "animerNotify",
           let dict = message.body as? [String: Any],
           let reqId = dict["id"] as? String,
           let action = dict["action"] as? String {
            handleNotificationMessage(id: reqId, action: action, payload: dict["payload"] as? [String: Any] ?? [:])
            return
        }

        if message.name == "animerClipboard",
           let dict = message.body as? [String: Any],
           let reqId = dict["id"] as? String,
           let action = dict["action"] as? String {
            if action == "copyPngBase64" {
                let b64 = dict["base64Png"] as? String ?? ""
                handleCopyPngToPasteboard(id: reqId, base64Png: b64)
            } else {
                resolveNativePromise(id: reqId, payload: ["ok": false, "error": "unknown-action"])
            }
            return
        }

        if message.name == "animerSniff",
           let dict = message.body as? [String: Any],
           let reqId = dict["id"] as? String,
           let pageUrl = dict["url"] as? String {
            let headers = dict["headers"] as? [String: String] ?? [:]
            startMediaSniffer(id: reqId, pageUrl: pageUrl, headers: headers)
            return
        }

        if message.name == "animerSniffHit",
           let foundUrl = message.body as? String,
           !foundUrl.isEmpty {
            if let parsed = URL(string: foundUrl), SnifferUrlGuard.isSafeUrlSync(parsed) {
                finishMediaSniffer(url: foundUrl)
            } else {
                appendNativeLog(level: "WARN", message: "Ignored unsafe sniffed media URL: \(foundUrl)")
            }
        }
    }

    private func validateSniffUrlAsync(_ url: URL, completion: @escaping (Bool) -> Void) {
        guard SnifferUrlGuard.isSafeUrlSync(url), let rawHost = url.host else {
            completion(false)
            return
        }
        let host = SnifferUrlGuard.normalizeHost(rawHost)
        if SnifferUrlGuard.isIpLiteral(host) {
            completion(true)
            return
        }

        let now = Date()
        snifferDnsLock.lock()
        if let hit = snifferDnsCache[host] {
            if hit.expiresAt > now {
                snifferDnsLock.unlock()
                completion(hit.safe)
                return
            }
            snifferDnsCache.removeValue(forKey: host)
        }
        snifferDnsLock.unlock()

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let isSafe = !SnifferUrlGuard.resolvesToPrivateIp(host)
            if let self = self {
                self.snifferDnsLock.lock()
                if self.snifferDnsCache.count >= 200 {
                    self.snifferDnsCache.removeAll(keepingCapacity: true)
                }
                self.snifferDnsCache[host] = (safe: isSafe, expiresAt: Date().addingTimeInterval(60.0))
                self.snifferDnsLock.unlock()
            }
            DispatchQueue.main.async {
                completion(isSafe)
            }
        }
    }

    private func teardownSniffer() {
        snifferTimeout?.cancel()
        snifferTimeout = nil
        snifferDelegate = nil
        if let wv = snifferWebView {
            snifferWebView = nil
            wv.navigationDelegate = nil
            wv.uiDelegate = nil
            wv.stopLoading()
            wv.pauseAllMediaPlayback(completionHandler: nil)
            wv.closeAllMediaPresentations(completionHandler: nil)
            wv.configuration.userContentController.removeAllUserScripts()
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "animerSniffHit")
            wv.loadHTMLString("", baseURL: nil)
            wv.removeFromSuperview()
            let dataStore = wv.configuration.websiteDataStore
            dataStore.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
        }
    }

    private func startMediaSniffer(id: String, pageUrl: String, headers: [String: String]) {
        if let prevId = snifferRequestId {
            resolveSniffPromise(id: prevId, url: nil)
        }
        teardownSniffer()
        snifferRequestId = id

        guard let targetUrl = URL(string: pageUrl), SnifferUrlGuard.isSafeUrlSync(targetUrl) else {
            appendNativeLog(level: "WARN", message: "Blocked unsafe sniffer target URL: \(pageUrl)")
            finishMediaSniffer(url: nil)
            return
        }

        let timeoutWork = DispatchWorkItem { [weak self] in
            self?.finishMediaSniffer(url: nil)
        }
        snifferTimeout = timeoutWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 12.0, execute: timeoutWork)

        validateSniffUrlAsync(targetUrl) { [weak self] isSafe in
            guard let self = self, !self.isShuttingDown, self.snifferRequestId == id else {
                return
            }
            guard isSafe else {
                self.appendNativeLog(level: "WARN", message: "Blocked sniffer target resolving to private IP: \(targetUrl.host ?? pageUrl)")
                self.finishMediaSniffer(url: nil)
                return
            }

            let sniffCfg = WKWebViewConfiguration()
            sniffCfg.websiteDataStore = .nonPersistent()
            sniffCfg.mediaTypesRequiringUserActionForPlayback = []
            sniffCfg.preferences.javaScriptCanOpenWindowsAutomatically = false
            sniffCfg.preferences.isElementFullscreenEnabled = false
            sniffCfg.suppressesIncrementalRendering = true
            sniffCfg.userContentController.add(self, name: "animerSniffHit")

            let snifferJs = #"""
            (function() {
              if (window.__animerHooked) return;
              window.__animerHooked = true;
              var mediaRe = /\.(m3u8|mp4|m4v|webm)(\?|$|#)/i;
              var badRe = /(doubleclick|googlesyndication|adservice|analytics|cnzz)/i;
              var sent = false;
              var scanTimer = null;

              // Suppress background side effects (audio output, popups, dialogs, WebAudio)
              try {
                window.open = function() { return null; };
                window.alert = function() {};
                window.confirm = function() { return false; };
                window.prompt = function() { return null; };
                window.print = function() {};
              } catch (e) {}
              try {
                var origAudioCtx = window.AudioContext || window.webkitAudioContext;
                if (origAudioCtx) {
                  var SilentAudioCtx = function() {
                    var ctx = new origAudioCtx();
                    try { ctx.suspend(); } catch (e) {}
                    return ctx;
                  };
                  if (window.AudioContext) window.AudioContext = SilentAudioCtx;
                  if (window.webkitAudioContext) window.webkitAudioContext = SilentAudioCtx;
                }
              } catch (e) {}
              function muteEl(el) {
                if (!el) return;
                try {
                  el.muted = true;
                  el.defaultMuted = true;
                  el.volume = 0;
                } catch (e) {}
              }
              try {
                var origPlay = HTMLMediaElement.prototype.play;
                if (origPlay) {
                  HTMLMediaElement.prototype.play = function() {
                    muteEl(this);
                    return origPlay.apply(this, arguments);
                  };
                }
              } catch (e) {}

              function report(u) {
                if (sent || !u || typeof u !== 'string') return;
                var abs = u;
                try { abs = new URL(u, location.href).href; } catch (e) {}
                if (!/^https?:\/\//i.test(abs)) return;
                if (badRe.test(abs)) return;
                if (mediaRe.test(abs)) {
                  sent = true;
                  if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
                  try { window.webkit.messageHandlers.animerSniffHit.postMessage(abs); } catch (e) {}
                }
              }
              var origFetch = window.fetch;
              if (origFetch) {
                window.fetch = function(input) {
                  var u = typeof input === 'string' ? input : (input && input.url);
                  report(u);
                  return origFetch.apply(this, arguments);
                };
              }
              var origOpen = XMLHttpRequest.prototype.open;
              XMLHttpRequest.prototype.open = function(method, url) {
                report(url);
                return origOpen.apply(this, arguments);
              };
              var origSetAttr = Element.prototype.setAttribute;
              Element.prototype.setAttribute = function(name, value) {
                if (name && String(name).toLowerCase() === 'src') report(String(value));
                return origSetAttr.apply(this, arguments);
              };
              function scanDom() {
                if (sent) return;
                var mediaNodes = document.querySelectorAll('video, audio');
                for (var m = 0; m < mediaNodes.length; m++) {
                  muteEl(mediaNodes[m]);
                }
                var nodes = document.querySelectorAll('video, source');
                for (var i = 0; i < nodes.length; i++) {
                  report(nodes[i].currentSrc || nodes[i].src || nodes[i].getAttribute('src'));
                }
                if (window.performance && performance.getEntriesByType) {
                  var entries = performance.getEntriesByType('resource');
                  for (var j = 0; j < entries.length; j++) {
                    report(entries[j].name);
                  }
                }
              }
              scanTimer = setInterval(scanDom, 450);
              document.addEventListener('DOMContentLoaded', scanDom);
            })();
            """#

            let hookScript = WKUserScript(source: snifferJs, injectionTime: .atDocumentStart, forMainFrameOnly: false)
            sniffCfg.userContentController.addUserScript(hookScript)

            let delegate = SnifferWebViewDelegate(
                validateUrlAsync: { [weak self] url, cb in
                    guard let self = self else { cb(false); return }
                    self.validateSniffUrlAsync(url, completion: cb)
                },
                onBlocked: { [weak self] msg in
                    self?.appendNativeLog(level: "WARN", message: msg)
                },
                onDirectMediaUrl: { [weak self] mediaUrl in
                    self?.finishMediaSniffer(url: mediaUrl)
                }
            )
            self.snifferDelegate = delegate

            let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 1024, height: 640), configuration: sniffCfg)
            wv.navigationDelegate = delegate
            wv.uiDelegate = delegate
            if let ua = headers["User-Agent"] ?? headers["user-agent"], !ua.isEmpty {
                wv.customUserAgent = ua
            }
            self.snifferWebView = wv

            var request = URLRequest(url: targetUrl)
            for (k, v) in headers {
                if k.lowercased() != "host" {
                    request.setValue(v, forHTTPHeaderField: k)
                }
            }
            wv.load(request)
        }
    }

    private func finishMediaSniffer(url: String?) {
        let reqId = snifferRequestId
        snifferRequestId = nil
        teardownSniffer()
        if let id = reqId {
            resolveSniffPromise(id: id, url: url)
        }
    }

    private func resolveSniffPromise(id: String, url: String?) {
        let payload: [Any] = [id, url as Any]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "(function(a){ window.__ANIMER_SNIFF_RESOLVE__(a[0], a[1]); })(\(json));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - Local Node Backend Management

    private func findNodeCandidates() -> [String] {
        var raw: [String] = []
        // 1. Prefer standalone bundled Node inside Animer.app/Contents/Resources/bin/node (zero system deps!)
        if let resPath = Bundle.main.resourcePath {
            raw.append((resPath as NSString).appendingPathComponent("bin/node"))
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        raw.append(contentsOf: [
            ProcessInfo.processInfo.environment["ANIMER_NODE_BIN"] ?? "",
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.asdf/shims/node",
        ])
        let nvmDir = "\(home)/.nvm/versions/node"
        if let versions = try? FileManager.default.contentsOfDirectory(atPath: nvmDir) {
            for v in versions.sorted().reversed() {
                raw.append("\(nvmDir)/\(v)/bin/node")
            }
        }
        let probe = Process()
        probe.executableURL = URL(fileURLWithPath: "/bin/zsh")
        probe.arguments = ["-lc", "command -v node"]
        let pipe = Pipe()
        probe.standardOutput = pipe
        probe.standardError = FileHandle.nullDevice
        if (try? probe.run()) != nil {
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            probe.waitUntilExit()
            if let found = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !found.isEmpty {
                raw.append(found)
            }
        }

        var seen = Set<String>()
        var result: [String] = []
        for path in raw where !path.isEmpty {
            if seen.insert(path).inserted && FileManager.default.isExecutableFile(atPath: path) {
                result.append(path)
            }
        }
        return result
    }

    private func isNodeBinaryRunnable(_ path: String) -> Bool {
        let probe = Process()
        probe.executableURL = URL(fileURLWithPath: path)
        probe.arguments = ["-v"]
        let outPipe = Pipe()
        probe.standardOutput = outPipe
        probe.standardError = FileHandle.nullDevice
        guard (try? probe.run()) != nil else {
            return false
        }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        probe.waitUntilExit()
        guard probe.terminationStatus == 0,
              let ver = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return false
        }
        return ver.hasPrefix("v")
    }

    private func clearBackendStderr() {
        backendStderrLock.lock()
        backendStderrText = ""
        backendStderrLock.unlock()
    }

    private func appendBackendStderr(_ text: String) {
        backendStderrLock.lock()
        backendStderrText.append(text)
        if backendStderrText.count > 4000 {
            backendStderrText = String(backendStderrText.suffix(4000))
        }
        backendStderrLock.unlock()
    }

    private func readBackendStderr() -> String {
        backendStderrLock.lock()
        let copy = backendStderrText
        backendStderrLock.unlock()
        return copy
    }

    private func resolveAppDirectory() -> String {
        if let envDir = ProcessInfo.processInfo.environment["ANIMER_APP_DIR"], !envDir.isEmpty {
            return envDir
        }
        if let resPath = Bundle.main.resourcePath {
            let bundled = (resPath as NSString).appendingPathComponent("app")
            if FileManager.default.fileExists(atPath: (bundled as NSString).appendingPathComponent("src/server.js")) {
                return bundled
            }
        }
        return FileManager.default.currentDirectoryPath
    }

    private func startBackendAndLoad() {
        let appDir = resolveAppDirectory()
        let serverJs = (appDir as NSString).appendingPathComponent("src/server.js")

        guard FileManager.default.fileExists(atPath: serverJs) else {
            showInlineError("未找到 Animer 服务端入口：\(serverJs)")
            return
        }

        let candidates = findNodeCandidates()
        guard !candidates.isEmpty else {
            showInlineError("未检测到 Node.js（需要 Node 20/22+）。\n请使用 Homebrew 安装：brew install node")
            return
        }

        // Prefer the first Node binary that actually executes `-v` (skips broken bundled/dylib binaries)
        let nodeBin = candidates.first(where: { isNodeBinaryRunnable($0) }) ?? candidates[0]
        activeNodeBin = nodeBin
        activeAppDir = appDir
        activeServerJs = serverJs
        port = preferredPort
        portRetryCount = 0
        crashRestartCount = 0
        hasLoadedMainUI = false
        appendNativeLog(level: "INFO", message: "Starting backend with node=\(nodeBin) port=\(port)")
        launchBackend(nodeBin: nodeBin, appDir: appDir, serverJs: serverJs, isRecovery: false)
    }

    private func launchBackend(nodeBin: String, appDir: String, serverJs: String, isRecovery: Bool = false) {
        pendingRestartWork?.cancel()
        pendingRestartWork = nil
        terminateServerProcess()
        clearBackendStderr()

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [serverJs]
        proc.currentDirectoryURL = URL(fileURLWithPath: appDir)

        var env = ProcessInfo.processInfo.environment
        env["ANIMER_APP_MODE"] = "1"
        env["ANIMER_APP_BUNDLE"] = Bundle.main.bundlePath
        env["ANIMER_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        env["ANIMER_PORT"] = String(port)
        env["ANIMER_HOST"] = "127.0.0.1"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\(env["PATH"] ?? "")"
        proc.environment = env

        let stderrPipe = Pipe()
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            if let text = String(data: data, encoding: .utf8), !text.isEmpty {
                self?.appendBackendStderr(text)
                self?.appendNativeLog(level: "WARN", message: "[node-stderr] \(text.trimmingCharacters(in: .whitespacesAndNewlines))")
            }
        }
        proc.standardError = stderrPipe
        proc.standardOutput = FileHandle.nullDevice

        proc.terminationHandler = { [weak self] exitedProc in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if self.isShuttingDown || !self.hasLoadedMainUI || self.serverProcess !== exitedProc {
                    return
                }
                if exitedProc.terminationReason == .exit && exitedProc.terminationStatus == 0 {
                    return
                }
                self.handleUnexpectedBackendExit(exitCode: exitedProc.terminationStatus)
            }
        }

        do {
            try proc.run()
            serverProcess = proc
        } catch {
            stderrPipe.fileHandleForReading.readabilityHandler = nil
            appendNativeLog(level: "ERROR", message: "Failed to launch Node process: \(error.localizedDescription)")
            showInlineError("启动本地后端服务失败：\(error.localizedDescription)\nNode 路径：\(nodeBin)", allowRestart: true)
            return
        }

        pollHealthAndOpen(nodeBin: nodeBin, appDir: appDir, serverJs: serverJs, attemptsLeft: 50, isRecovery: isRecovery)
    }

    private func handleUnexpectedBackendExit(exitCode: Int32) {
        if isShuttingDown { return }
        guard let nodeBin = activeNodeBin, let appDir = activeAppDir, let serverJs = activeServerJs else {
            showInlineError("本地后端服务异常退出（退出码 \(exitCode)）。", allowRestart: true)
            return
        }

        let now = Date()
        if let last = lastCrashTime, now.timeIntervalSince(last) > 60.0 {
            crashRestartCount = 0
        }
        lastCrashTime = now

        let errSnippet = readBackendStderr().trimmingCharacters(in: .whitespacesAndNewlines)
        appendNativeLog(level: "ERROR", message: "Backend exited unexpectedly (code=\(exitCode), count=\(crashRestartCount + 1)): \(String(errSnippet.prefix(400)))")

        if crashRestartCount >= 5 {
            stopHealthWatchdog()
            let logPath = nativeLogFilePath()
            let detail = errSnippet.isEmpty ? "" : "\n\(String(errSnippet.prefix(400)))"
            showInlineError("本地服务 1 分钟内连续异常重启 5 次，已暂停自动拉起（退出码 \(exitCode)）。\n日志文件：\(logPath)\(detail)", allowRestart: true)
            return
        }

        crashRestartCount += 1
        let attempt = crashRestartCount
        let delays: [TimeInterval] = [0.6, 1.2, 2.5, 4.0, 5.0]
        let delay = delays[min(attempt - 1, delays.count - 1)]

        let notifyJs = "if (typeof window.__ANIMER_ON_BACKEND_RECOVERY__ === 'function') window.__ANIMER_ON_BACKEND_RECOVERY__('restarting', \(attempt));"
        webView?.evaluateJavaScript(notifyJs, completionHandler: nil)

        pendingRestartWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, !self.isShuttingDown else { return }
            self.appendNativeLog(level: "INFO", message: "Auto-recovering backend (attempt \(attempt)) on port \(self.port)")
            self.launchBackend(nodeBin: nodeBin, appDir: appDir, serverJs: serverJs, isRecovery: true)
        }
        pendingRestartWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func pollHealthAndOpen(nodeBin: String, appDir: String, serverJs: String, attemptsLeft: Int, isRecovery: Bool = false) {
        let currentPort = port
        let healthUrl = URL(string: "http://127.0.0.1:\(currentPort)/api/health")!
        let task = localSession.dataTask(with: healthUrl) { [weak self] _, response, _ in
            guard let self = self else { return }
            if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                DispatchQueue.main.async {
                    let wasLoaded = self.hasLoadedMainUI
                    self.hasLoadedMainUI = true
                    self.startHealthWatchdog()
                    if isRecovery && wasLoaded,
                       let curUrl = self.webView.url,
                       curUrl.host == "127.0.0.1" || curUrl.host == "localhost" {
                        self.appendNativeLog(level: "INFO", message: "Backend recovered on port \(currentPort); reloading WebView with fresh API token")
                        self.webView.reloadFromOrigin()
                    } else {
                        let appUrl = URL(string: "http://127.0.0.1:\(currentPort)/")!
                        let req = URLRequest(url: appUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
                        self.webView.load(req)
                    }
                }
                return
            }
            if let proc = self.serverProcess, !proc.isRunning {
                Thread.sleep(forTimeInterval: 0.08)
                let errText = self.readBackendStderr().trimmingCharacters(in: .whitespacesAndNewlines)
                if errText.contains("EADDRINUSE") && self.portRetryCount < 10 {
                    DispatchQueue.main.async {
                        self.portRetryCount += 1
                        self.port += 1
                        self.launchBackend(nodeBin: nodeBin, appDir: appDir, serverJs: serverJs, isRecovery: isRecovery)
                    }
                    return
                }
                let snippet = errText.isEmpty ? "（无详细错误输出）" : String(errText.prefix(500))
                let exitCode = proc.terminationStatus
                self.appendNativeLog(level: "ERROR", message: "Backend exited early on port \(currentPort) (code=\(exitCode)): \(snippet)")
                DispatchQueue.main.async {
                    self.showInlineError("本地服务启动后提前退出（端口 \(currentPort)，退出码 \(exitCode)）。\nNode 路径：\(nodeBin)\n\(snippet)", allowRestart: true)
                }
                return
            }
            if attemptsLeft > 0 {
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) {
                    self.pollHealthAndOpen(nodeBin: nodeBin, appDir: appDir, serverJs: serverJs, attemptsLeft: attemptsLeft - 1, isRecovery: isRecovery)
                }
            } else {
                let errText = self.readBackendStderr().trimmingCharacters(in: .whitespacesAndNewlines)
                let detail = errText.isEmpty ? "" : "\n\(String(errText.prefix(500)))"
                self.appendNativeLog(level: "ERROR", message: "Backend health check timed out on port \(currentPort): \(detail)")
                DispatchQueue.main.async {
                    self.showInlineError("等待本地服务响应超时（端口 \(currentPort)）。请确认端口未被占用。\(detail)", allowRestart: true)
                }
            }
        }
        task.resume()
    }

    private func showInlineError(_ message: String, allowRestart: Bool = false) {
        let escaped = message
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\n", with: "<br/>")
        let restartBtnHtml = allowRestart
            ? "<button onclick=\"window.webkit.messageHandlers.animerWindow.postMessage({action:'restartBackend'})\" style=\"margin-top:16px;padding:8px 18px;border-radius:8px;border:none;background:#0a84ff;color:#fff;font-size:13px;font-weight:600;cursor:pointer\">重新启动本地服务</button>"
            : ""
        let html = """
        <!doctype html><html><body style="background:#0e0f12;color:#f2f4f8;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;padding:24px;text-align:center;">
        <div style="max-width:680px"><h2 style="margin-bottom:10px">Animer 服务需要恢复</h2><p style="color:#a1a8b5;line-height:1.6;word-break:break-word">\(escaped)</p>\(restartBtnHtml)</div>
        </body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    @objc private func reloadWebView() {
        webView.reloadFromOrigin()
    }

    @objc private func openSettingsMenu() {
        webView?.evaluateJavaScript(
            "if (typeof window.__ANIMER_OPEN_SETTINGS__ === 'function') window.__ANIMER_OPEN_SETTINGS__();",
            completionHandler: nil
        )
    }

    @objc private func navigateBackMenu() {
        webView?.evaluateJavaScript(
            "if (typeof window.__ANIMER_NAV_BACK__ === 'function') window.__ANIMER_NAV_BACK__();",
            completionHandler: nil
        )
    }

    @objc private func navigateForwardMenu() {
        webView?.evaluateJavaScript(
            "if (typeof window.__ANIMER_NAV_FORWARD__ === 'function') window.__ANIMER_NAV_FORWARD__();",
            completionHandler: nil
        )
    }

    private func setupNativeGesturesAndWakeObserver() {
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleSystemDidWake(_:)),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )

        swipeMonitor = NSEvent.addLocalMonitorForEvents(matching: .swipe) { [weak self] event in
            guard let self = self, self.hasLoadedMainUI else { return event }
            if event.deltaX > 0 {
                self.navigateBackMenu()
                return nil
            } else if event.deltaX < 0 {
                self.navigateForwardMenu()
                return nil
            }
            return event
        }
    }

    @objc private func handleSystemDidWake(_ notification: Notification) {
        if isShuttingDown || !hasLoadedMainUI || isWakeProbeInFlight { return }
        appendNativeLog(level: "INFO", message: "System woke from sleep; verifying local backend health")

        guard let proc = serverProcess, proc.isRunning else {
            appendNativeLog(level: "WARN", message: "Backend process was not running after wake; triggering recovery")
            handleUnexpectedBackendExit(exitCode: -1)
            return
        }

        isWakeProbeInFlight = true
        let currentPort = port
        guard let healthUrl = URL(string: "http://127.0.0.1:\(currentPort)/api/health") else {
            isWakeProbeInFlight = false
            return
        }
        let task = localSession.dataTask(with: healthUrl) { [weak self] _, response, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isWakeProbeInFlight = false
                if self.isShuttingDown { return }
                if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                    self.webView?.evaluateJavaScript(
                        "if (typeof window.__ANIMER_ON_SYSTEM_WAKE__ === 'function') window.__ANIMER_ON_SYSTEM_WAKE__('healthy');",
                        completionHandler: nil
                    )
                } else {
                    self.appendNativeLog(level: "WARN", message: "Post-wake backend health check failed (\(err?.localizedDescription ?? "non-200")); recovering")
                    self.handleUnexpectedBackendExit(exitCode: -2)
                }
            }
        }
        task.resume()
    }

    @objc private func restartBackendManually() {
        appendNativeLog(level: "INFO", message: "Manual backend restart triggered")
        crashRestartCount = 0
        portRetryCount = 0
        if let nodeBin = activeNodeBin, let appDir = activeAppDir, let serverJs = activeServerJs {
            launchBackend(nodeBin: nodeBin, appDir: appDir, serverJs: serverJs, isRecovery: hasLoadedMainUI)
        } else {
            startBackendAndLoad()
        }
    }

    @objc private func toggleAlwaysOnTopMenu() {
        setAlwaysOnTop(!isAlwaysOnTop)
    }

    private func setAlwaysOnTop(_ enabled: Bool) {
        isAlwaysOnTop = enabled
        window?.level = enabled ? .floating : .normal
        pinMenuItem?.state = enabled ? .on : .off
        let flag = enabled ? "true" : "false"
        let js = "window.__ANIMER_ALWAYS_ON_TOP__ = \(flag); if (typeof window.__ANIMER_ON_PIN_CHANGE__ === 'function') window.__ANIMER_ON_PIN_CHANGE__(\(flag));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func resolveNativePromise(id: String, payload: [String: Any]) {
        let wrapped: [Any] = [id, payload]
        guard let data = try? JSONSerialization.data(withJSONObject: wrapped, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "(function(a){ if (typeof window.__ANIMER_NATIVE_RESOLVE__ === 'function') window.__ANIMER_NATIVE_RESOLVE__(a[0], a[1]); })(\(json));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - Native macOS Notification Center (UNUserNotificationCenter)

    private func authStatusString(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "authorized"
        case .provisional: return "authorized"
        case .denied: return "denied"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    private func handleNotificationMessage(id: String, action: String, payload: [String: Any]) {
        guard let center = notificationCenter else {
            resolveNativePromise(id: id, payload: [
                "ok": false,
                "granted": false,
                "status": "unavailable",
                "reason": "系统通知仅在打包后的 Animer.app 环境中可用"
            ])
            return
        }

        if action == "getStatus" {
            center.getNotificationSettings { [weak self] settings in
                guard let self = self else { return }
                let st = self.authStatusString(settings.authorizationStatus)
                self.resolveNativePromise(id: id, payload: ["ok": true, "status": st])
            }
            return
        }

        if action == "requestPermission" {
            center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] granted, err in
                guard let self = self else { return }
                center.getNotificationSettings { settings in
                    var res: [String: Any] = [
                        "ok": granted,
                        "granted": granted,
                        "status": self.authStatusString(settings.authorizationStatus)
                    ]
                    if let err = err {
                        res["error"] = err.localizedDescription
                    }
                    self.resolveNativePromise(id: id, payload: res)
                }
            }
            return
        }

        if action == "send" {
            let deliver: () -> Void = { [weak self] in
                guard let self = self else { return }
                let content = UNMutableNotificationContent()
                content.title = (payload["title"] as? String) ?? "Animer 追番更新"
                if let sub = payload["subtitle"] as? String, !sub.isEmpty {
                    content.subtitle = sub
                }
                content.body = (payload["body"] as? String) ?? "点击打开 Animer 观看新剧集"
                content.sound = .default
                var userInfo: [AnyHashable: Any] = [:]
                if let aid = payload["animeId"] as? String { userInfo["animeId"] = aid }
                if let ep = payload["episode"] { userInfo["episode"] = ep }
                if let sid = payload["sourceId"] as? String { userInfo["sourceId"] = sid }
                if let rname = payload["routeName"] as? String { userInfo["routeName"] = rname }
                content.userInfo = userInfo

                let reqIdentifier = (payload["id"] as? String) ?? "animer-\(UUID().uuidString)"
                let req = UNNotificationRequest(identifier: reqIdentifier, content: content, trigger: nil)
                center.add(req) { err in
                    if let err = err {
                        self.resolveNativePromise(id: id, payload: [
                            "ok": false,
                            "status": "error",
                            "error": err.localizedDescription
                        ])
                    } else {
                        self.resolveNativePromise(id: id, payload: [
                            "ok": true,
                            "status": "authorized",
                            "identifier": reqIdentifier
                        ])
                    }
                }
            }

            center.getNotificationSettings { [weak self] settings in
                guard let self = self else { return }
                switch settings.authorizationStatus {
                case .authorized, .provisional:
                    deliver()
                case .notDetermined:
                    center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, err in
                        if granted {
                            deliver()
                        } else {
                            self.resolveNativePromise(id: id, payload: [
                                "ok": false,
                                "status": "denied",
                                "error": err?.localizedDescription ?? "用户未授予系统通知权限"
                            ])
                        }
                    }
                default:
                    self.resolveNativePromise(id: id, payload: [
                        "ok": false,
                        "status": "denied",
                        "error": "系统通知权限已关闭，请在 macOS 系统设置 → 通知 → Animer 中开启"
                    ])
                }
            }
            return
        }

        resolveNativePromise(id: id, payload: ["ok": false, "error": "unknown-action"])
    }

    private func dispatchNotificationClickToWeb(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "(function(p){ if (typeof window.__ANIMER_ON_NOTIFICATION_CLICK__ === 'function') window.__ANIMER_ON_NOTIFICATION_CLICK__(p); })(\(json));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        var payload: [String: Any] = [:]
        if let aid = info["animeId"] as? String { payload["animeId"] = aid }
        if let ep = info["episode"] { payload["episode"] = ep }
        if let sid = info["sourceId"] as? String { payload["sourceId"] = sid }
        if let rname = info["routeName"] as? String { payload["routeName"] = rname }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.window?.deminiaturize(nil)
            self.window?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            if self.hasLoadedMainUI {
                self.dispatchNotificationClickToWeb(payload)
            } else {
                self.pendingNotificationPayload = payload
            }
        }
        completionHandler()
    }

    // MARK: - Native macOS Clipboard Bridge (NSPasteboard PNG)

    private func handleCopyPngToPasteboard(id: String, base64Png: String) {
        let cleaned: String
        if let range = base64Png.range(of: "base64,") {
            cleaned = String(base64Png[range.upperBound...])
        } else {
            cleaned = base64Png
        }
        guard let pngData = Data(base64Encoded: cleaned, options: .ignoreUnknownCharacters),
              !pngData.isEmpty,
              let image = NSImage(data: pngData) else {
            resolveNativePromise(id: id, payload: ["ok": false, "error": "无效的 PNG 图像数据"])
            return
        }
        DispatchQueue.main.async { [weak self] in
            let pb = NSPasteboard.general
            pb.clearContents()
            let wrotePng = pb.setData(pngData, forType: .png)
            if !wrotePng {
                pb.writeObjects([image])
            }
            self?.resolveNativePromise(id: id, payload: [
                "ok": true,
                "bytes": pngData.count
            ])
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let pending = pendingNotificationPayload {
            pendingNotificationPayload = nil
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                self?.dispatchNotificationClickToWeb(pending)
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url,
           let host = url.host,
           host != "127.0.0.1" && host != "localhost" {
            if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        return nil
    }
}

let app = NSApplication.shared
let delegate = AnimerAppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
