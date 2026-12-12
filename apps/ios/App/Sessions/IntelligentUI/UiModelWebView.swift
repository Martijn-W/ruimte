import SwiftUI
import UIKit
import WebKit

/// Serves the model viewer's page, its script and one model's bytes from memory under a scheme of the app's own. The
/// page's policy lets it reach only those and the pictures a model carries inside itself, so a model names nothing the
/// page would fetch.
@MainActor final class UiModelPageScheme: NSObject, WKURLSchemeHandler {
    static let scheme = "ruimte-model"
    private static let host = "viewer"
    private static let policy =
        "default-src 'none'; script-src 'self'; connect-src 'self' blob: data:; img-src blob: data:; "
        + "style-src 'unsafe-inline'"
    private static let page = Data(
        """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
        <style>html, body, #host { margin: 0; height: 100%; overflow: hidden; background: transparent; }</style>
        </head>
        <body><div id="host"></div><script src="viewer.js"></script></body>
        </html>
        """.utf8)
    private static let script = Bundle.main.url(forResource: "model-viewer", withExtension: "js").flatMap {
        try? Data(contentsOf: $0)
    }
    private let model: Data
    private let mime: String

    init(model: Data, mime: String) {
        self.model = model
        self.mime = mime
    }

    static func pageURL(dark: Bool) -> URL {
        URL(string: "\(scheme)://\(host)/\(dark ? "?dark" : "")")!
    }

    static func isPage(_ url: URL?) -> Bool {
        url?.scheme == scheme && url?.host() == host && url?.path() == "/"
    }

    func answer(_ url: URL?) -> (response: HTTPURLResponse, data: Data)? {
        guard let url, url.scheme == Self.scheme, url.host() == Self.host else { return nil }
        let found: (type: String, data: Data?) =
            switch url.path() {
            case "/": ("text/html; charset=utf-8", Self.page)
            case "/viewer.js": ("text/javascript; charset=utf-8", Self.script)
            case "/model": (mime, model)
            default: ("", nil)
            }
        guard let data = found.data,
            let response = HTTPURLResponse(
                url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": found.type, "Content-Length": String(data.count),
                    "Content-Security-Policy": Self.policy, "Cache-Control": "no-store",
                ])
        else { return nil }
        return (response, data)
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let answer = answer(task.request.url) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        task.didReceive(answer.response)
        task.didReceive(answer.data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

enum UiModelReport: Equatable {
    case ready(animated: Bool)
    case failed

    /// What the page posts once its model is drawn or refused; anything else is no report.
    static func of(_ body: Any) -> Self? {
        guard let message = body as? [String: Any] else { return nil }
        switch message["kind"] as? String {
        case "ready": return .ready(animated: message["animated"] as? Bool ?? false)
        case "failed": return .failed
        default: return nil
        }
    }
}

/// A binary glTF drawn by the desktop's own viewer in a web view, since the system has no reader for the format: the
/// same light, grid and materials as on the desktop. ModelIO reads a USDZ and an STL, which stay with SceneKit.
struct UiModelWebView: UIViewRepresentable {
    let model: Data
    let label: String
    let dark: Bool
    let resets: Int
    let playing: Bool
    let report: (UiModelReport) -> Void

    nonisolated static let mime = "model/gltf-binary"

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        static let handler = "model"
        var report: (UiModelReport) -> Void
        var dark = false
        var resets = 0
        var playing = false
        var ready = false
        weak var view: WKWebView?

        init(report: @escaping (UiModelReport) -> Void) {
            self.report = report
        }

        func run(_ call: String) {
            guard ready else { return }
            view?.evaluateJavaScript("window.ruimteModel.\(call)")
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let report = UiModelReport.of(message.body) else { return }
            if case .ready = report {
                ready = true
                // What changed while the model was still being read.
                run("setDark(\(dark))")
                run("setPlaying(\(playing))")
            }
            self.report(report)
        }

        func webView(
            _ webView: WKWebView, decidePolicyFor action: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            UiModelPageScheme.isPage(action.request.url) ? .allow : .cancel
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
            report(.failed)
        }

        func webView(
            _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error
        ) {
            report(.failed)
        }

        /// The system ends the page's process when a model takes more memory than the page gets.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            report(.failed)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(report: report) }

    func makeUIView(context: Context) -> WKWebView {
        let view = Self.webView(model: model, dark: dark, coordinator: context.coordinator)
        view.accessibilityLabel = label
        context.coordinator.resets = resets
        context.coordinator.playing = playing
        return view
    }

    static func webView(model: Data, dark: Bool, coordinator: Coordinator) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(
            UiModelPageScheme(model: model, mime: mime), forURLScheme: UiModelPageScheme.scheme)
        configuration.userContentController.add(coordinator, name: Coordinator.handler)
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.scrollView.bounces = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        // A native pan takes priority over swipe-back. WebKit still needs the touches to orbit the model.
        let orbit = UIPanGestureRecognizer()
        orbit.cancelsTouchesInView = false
        view.addGestureRecognizer(orbit)
        view.allowsLinkPreview = false
        view.navigationDelegate = coordinator
        view.isAccessibilityElement = true
        view.accessibilityTraits = .image
        coordinator.view = view
        coordinator.dark = dark
        view.load(URLRequest(url: UiModelPageScheme.pageURL(dark: dark)))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.report = report
        view.accessibilityLabel = label
        if coordinator.dark != dark {
            coordinator.dark = dark
            coordinator.run("setDark(\(dark))")
        }
        if coordinator.playing != playing {
            coordinator.playing = playing
            coordinator.run("setPlaying(\(playing))")
        }
        if coordinator.resets != resets {
            coordinator.resets = resets
            coordinator.run("resetCamera()")
        }
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.configuration.userContentController.removeScriptMessageHandler(forName: Coordinator.handler)
    }
}

/// The tools over a model: play or pause for one that moves, and the way back to how it opened.
struct UiModelTools: View {
    let iconSize: CGFloat
    /// Nil for a model without an animation.
    var playing: Binding<Bool>? = nil
    let reset: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            if let playing {
                tool(
                    playing.wrappedValue ? "pause" : "play",
                    playing.wrappedValue ? String(localized: "Pause") : String(localized: "Play")
                ) { playing.wrappedValue.toggle() }
            }
            tool("rotate-ccw", String(localized: "Reset camera"), action: reset)
        }
    }

    private func tool(_ icon: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(lucide: icon, size: iconSize).foregroundStyle(MobileStyle.muted)
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}
