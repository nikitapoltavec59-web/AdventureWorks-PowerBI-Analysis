import SwiftUI
import WebKit

@main
struct FlashcardsApp: App {
    @StateObject private var host = WebHost()

    var body: some Scene {
        WindowGroup {
            WebContainer(webView: host.webView)
                .ignoresSafeArea()
                .background(Color(UIColor.systemGroupedBackground).ignoresSafeArea())
                .onOpenURL { url in host.openFile(url) }
        }
    }
}

/// SwiftUI wrapper around the single, long-lived web view.
struct WebContainer: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// Owns the WKWebView that runs the bundled flashcards app (the same code as the Safari version)
/// and bridges the few things a web page can't do well inside an app: JS dialogs, sharing a file,
/// and receiving decks opened from other apps ("Открыть в Карточки").
final class WebHost: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let webView: WKWebView
    private let files = LocalFileServer()
    private var loaded = false
    private var pendingScripts: [String] = []

    override init() {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(files, forURLScheme: LocalFileServer.scheme)
        config.websiteDataStore = .default() // persistent: decks and progress survive restarts
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        let content = WKUserContentController()
        content.addUserScript(WKUserScript(source: "window.__NATIVE_APP__ = true;",
                                           injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController = content

        webView = WKWebView(frame: .zero, configuration: config)
        super.init()

        content.add(self, name: "share")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .systemGroupedBackground
        webView.scrollView.backgroundColor = .systemGroupedBackground
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsLinkPreview = false
        if #available(iOS 16.4, *) { webView.isInspectable = true }
        webView.load(URLRequest(url: LocalFileServer.url("index.html")))
    }

    // MARK: Opening decks from other apps

    func openFile(_ url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("incoming", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let token = UUID().uuidString
        let dest = dir.appendingPathComponent(token)
        do {
            try FileManager.default.copyItem(at: url, to: dest)
        } catch {
            runJS("alert(\(jsString("Не удалось прочитать файл: " + error.localizedDescription)))")
            return
        }
        // iOS copies documents opened from other apps into Documents/Inbox; we have our own copy now.
        if url.path.contains("/Documents/Inbox/") { try? FileManager.default.removeItem(at: url) }
        files.incoming[token] = dest
        let src = LocalFileServer.url("__incoming/" + token).absoluteString
        runJS("window.importFromNative && window.importFromNative(\(jsString(src)), \(jsString(url.lastPathComponent)))")
    }

    private func runJS(_ js: String) {
        if loaded { webView.evaluateJavaScript(js, completionHandler: nil) } else { pendingScripts.append(js) }
    }

    private func jsString(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        let arr = String(data: data, encoding: .utf8) ?? "[\"\"]"
        return String(arr.dropFirst().dropLast()) // strip [ ]
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        let scripts = pendingScripts
        pendingScripts.removeAll()
        scripts.forEach { webView.evaluateJavaScript($0, completionHandler: nil) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        webView.reload()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // external links (http/https) open in Safari, everything of our own stays in the app
        if let url = action.request.url, let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https", action.navigationType == .linkActivated {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // MARK: JS → native: share a file (progress backup)

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "share",
              let body = message.body as? [String: Any],
              let name = body["name"] as? String,
              let b64 = body["data"] as? String,
              let data = Data(base64Encoded: b64) else { return }
        let safeName = name.replacingOccurrences(of: "/", with: "_")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(safeName)
        do { try data.write(to: url, options: .atomic) } catch { return }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = webView
        sheet.popoverPresentationController?.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1)
        present(sheet)
    }

    // MARK: WKUIDelegate: alert / confirm / prompt

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        if !present(alert) { completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Отмена", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        if !present(alert) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Отмена", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(alert.textFields?.first?.text) })
        if !present(alert) { completionHandler(nil) }
    }

    @discardableResult
    private func present(_ vc: UIViewController) -> Bool {
        guard var top = webView.window?.rootViewController else { return false }
        while let next = top.presentedViewController { top = next }
        top.present(vc, animated: true)
        return true
    }
}

/// Serves the bundled web app (and decks handed over by iOS) under app://localhost/…
/// A custom scheme gives the page a stable origin, so IndexedDB storage persists, and lets fetch() load the .wasm file.
final class LocalFileServer: NSObject, WKURLSchemeHandler {
    static let scheme = "app"
    static func url(_ path: String) -> URL { URL(string: "\(scheme)://localhost/\(path)")! }

    var incoming: [String: URL] = [:]
    private let root: URL = (Bundle.main.url(forResource: "anki-app", withExtension: nil) ?? Bundle.main.bundleURL)
        .standardizedFileURL

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        var path = url.path
        if path.isEmpty || path == "/" { path = "/index.html" }

        var fileURL: URL?
        if path.hasPrefix("/__incoming/") {
            fileURL = incoming[String(path.dropFirst("/__incoming/".count))]
        } else {
            let candidate = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
            if candidate.path.hasPrefix(root.path) { fileURL = candidate }
        }

        guard let file = fileURL, let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: [:])!
            task.didReceive(resp)
            task.didReceive(Data())
            task.didFinish()
            return
        }
        let headers = [
            "Content-Type": Self.mime(file.pathExtension),
            "Content-Length": String(data.count),
            "Cache-Control": "no-cache",
        ]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    static func mime(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "webmanifest": return "application/json"
        case "wasm": return "application/wasm"
        case "png": return "image/png"
        case "svg": return "image/svg+xml"
        default: return "application/octet-stream"
        }
    }
}
