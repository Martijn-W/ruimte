import Observation
import SwiftUI
import UIKit
import WebKit

/// Why a loopback address of the project's machine does not show yet: nobody there shared its port with this phone,
/// or this phone asked and waits for a person there.
enum PortWait: Equatable {
    case notShared(port: Int)
    case asked(port: Int)
    case declined(port: Int)
    case failed(port: Int, message: String)

    var port: Int {
        switch self {
        case .notShared(let port), .asked(let port), .declined(let port), .failed(let port, _): port
        }
    }
}

@MainActor @Observable
private final class BrowserState {
    var address: String
    var loading = false
    var back = false
    var forward = false
    var problem: String?
    var webView: WKWebView?
    /// The store of a shared port's pages while the view shows one; nil for the phone's own pages.
    var portStore: WKWebsiteDataStore?
    var wait: PortWait?
    /// How many refusals of the proxy the page on screen had seen when it started, so only its own ones show.
    var refusalMark = 0
    @ObservationIgnored let site: () -> PortSite?
    /// The address the next web view loads, once the view for its store exists.
    @ObservationIgnored private var pending: URL?
    @ObservationIgnored private var waitingFor: URL?
    @ObservationIgnored private var started = false

    init(_ address: String, site: @escaping () -> PortSite?) {
        self.address = address
        self.site = site
    }

    var inPortMode: Bool { portStore != nil }

    func navigate() {
        guard let full = ViewSettings.address(address), let url = URL(string: full) else {
            problem = String(localized: "Enter an HTTP or HTTPS address.")
            return
        }
        open(url)
    }

    /// Opens an address, in the view for its kind: the phone's own pages, or a port the project's machine shared.
    func open(_ url: URL) {
        problem = nil
        let target = PortStandIn.shown(url)
        guard BrowserLoopback.isLoopback(target) else {
            wait = nil
            return show(target, portStore: nil)
        }
        // The web view runs on this phone, so a loopback address goes to the machine only through a port it shared.
        guard let site = site() else {
            problem = BrowserLoopback.refusal(for: target)
            return
        }
        guard let port = PortStandIn.port(of: target), let standIn = PortStandIn.standIn(for: target) else {
            problem = String(localized: "Only an http address of the project's machine opens here.")
            return
        }
        address = target.absoluteString
        guard site.grantID(forPort: port) != nil else {
            waitingFor = target
            wait = site.asked.contains(port) ? .asked(port: port) : .notShared(port: port)
            return
        }
        wait = nil
        if let portStore {
            return show(standIn, portStore: portStore)
        }
        Task {
            do {
                show(standIn, portStore: try await site.dataStore())
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    /// The grants or asks of the machine changed: an address that waited opens once its port is shared.
    func sharesChanged() {
        guard let site = site() else { return }
        // A person on the machine stopped sharing the port on screen: the page says so instead of failing its requests.
        if wait == nil, inPortMode, site.loaded, let shown = URL(string: address),
            let port = PortStandIn.port(of: shown),
            BrowserLoopback.isLoopback(shown), site.grantID(forPort: port) == nil
        {
            waitingFor = shown
            wait = .notShared(port: port)
            return
        }
        guard let wait, let waitingFor else { return }
        if site.grantID(forPort: wait.port) != nil {
            self.wait = nil
            self.waitingFor = nil
            return open(waitingFor)
        }
        if case .asked = wait, site.loaded, !site.asked.contains(wait.port) {
            self.wait = .declined(port: wait.port)
        }
    }

    func ask() {
        guard let wait, let site = site() else { return }
        let port = wait.port
        self.wait = .asked(port: port)
        Task {
            do {
                try await site.ask(port: port)
                sharesChanged()
            } catch {
                self.wait = .failed(port: port, message: error.localizedDescription)
            }
        }
    }

    private func show(_ url: URL, portStore: WKWebsiteDataStore?) {
        if portStore === self.portStore, let webView {
            webView.load(URLRequest(url: url))
            return
        }
        // Another store needs another web view; the new one loads the address once it exists.
        pending = url
        self.portStore = portStore
    }

    /// A new web view exists. The first one starts at the page's address; a later one loads what made it.
    func attached() {
        if let pending {
            self.pending = nil
            webView?.load(URLRequest(url: pending))
        } else if !started {
            navigate()
        }
        started = true
    }

    func restoreAddress() {
        if let url = webView?.url { address = PortStandIn.shown(url).absoluteString }
    }

    /// What the proxy refused for the page on screen, as one sentence.
    var refusalSentence: String? {
        guard inPortMode, let site = site(), site.refusals.count > refusalMark else { return nil }
        let hosts = Array(NSOrderedSet(array: Array(site.refusals[refusalMark...]))) as? [String] ?? []
        return String(
            localized:
                "Refused \(hosts.prefix(3).joined(separator: ", ")). A shared port's page loads only from its own port.",
            comment: "The addresses a page of a shared dev port asked for and did not get")
    }
}

/// A page in the browser of a view, with its address under the title, the way back and forward, reloading and
/// sharing in the bar at the bottom, and a new address from the menu. A loopback address belongs to the project's
/// machine and opens through the machine connection once a person there shared its port.
struct BrowserPage: View {
    @State private var state: BrowserState
    @State private var editing = false
    @State private var typed = ""
    /// The machine of the project, which a loopback address is on.
    let machineName: String?
    init(url: String, machineName: String? = nil, site: @escaping () -> PortSite? = { nil }) {
        _state = State(initialValue: BrowserState(url, site: site))
        self.machineName = machineName
    }
    private var url: URL? {
        URL(string: state.address).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
    }
    /// What can leave the phone: an address on the project's machine means nothing anywhere else.
    private var sharable: URL? { url.flatMap { BrowserLoopback.isLoopback($0) ? nil : $0 } }

    /// The host and port, and for a loopback address the machine it is on, as "localhost:5173 · on MacBook Pro".
    private var subtitle: String {
        guard let url, let host = url.host() else { return state.address }
        let address = url.port.map { "\(host):\($0)" } ?? host
        guard BrowserLoopback.isLoopback(url), let machineName else { return address }
        return String(
            localized: "\(address) · on \(machineName)",
            comment: "A browser's address, then the machine it is on")
    }

    var body: some View {
        MobileScrollViewport { insets in
            BrowserContent(state: state, viewportInsets: insets)
                .id(state.inPortMode)
        }
        .overlay {
            if let wait = state.wait {
                PortWaitCard(wait: wait, machineName: machineName, ask: state.ask)
            }
        }
        .overlay(alignment: .bottom) {
            if let problem = state.problem ?? state.refusalSentence {
                Text(problem).font(.footnote).multilineTextAlignment(.center)
                    .padding(.horizontal, 16).padding(.vertical, 8)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.horizontal, 16).padding(.bottom, 8)
            }
        }
        .onChange(of: state.site()?.grants) { state.sharesChanged() }
        .onChange(of: state.site()?.asked) { state.sharesChanged() }
        .pageBottomBar {
            Button {
                state.webView?.goBack()
            } label: {
                Image(lucide: "chevron-left", size: 18)
            }
            .disabled(!state.back)
            .accessibilityLabel("Back")
            Button {
                state.webView?.goForward()
            } label: {
                Image(lucide: "chevron-right", size: 18)
            }
            .disabled(!state.forward)
            .accessibilityLabel("Forward")
            Spacer()
            Button {
                if state.loading { state.webView?.stopLoading() } else { state.webView?.reload() }
            } label: {
                Image(lucide: state.loading ? "x" : "rotate-cw", size: 18)
            }
            .accessibilityLabel(state.loading ? "Stop" : "Reload")
            if let sharable {
                ShareLink(item: sharable) { Image(lucide: "share", size: 18) }
                    .accessibilityLabel("Share")
            } else {
                Button {
                } label: {
                    Image(lucide: "share", size: 18)
                }
                .disabled(true)
                .accessibilityLabel("Share")
            }
        }
        .navigationSubtitle(subtitle)
        .toolbar {
            ToolbarItem(id: "browser.actions", placement: .topBarTrailing) { moreMenu }
        }
        .alert("Address", isPresented: $editing) {
            TextField("https://", text: $typed)
                .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
            Button("Go") {
                state.address = typed
                state.navigate()
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var moreMenu: some View {
        Menu {
            Button(String(localized: "Go to address"), lucideIcon: "globe") {
                typed = state.address
                editing = true
            }
            if let sharable {
                Button(String(localized: "Copy link"), lucideIcon: "copy") { UIPasteboard.general.url = sharable }
                Button(String(localized: "Open in Safari"), lucideIcon: "external-link") {
                    UIApplication.shared.open(sharable)
                }
            }
        } label: {
            Image(lucide: "ellipsis")
        }
        .accessibilityLabel("Page actions")
    }
}

/// A port of the project's machine nobody shared with this phone yet: what it is, and the way to ask for it.
private struct PortWaitCard: View {
    let wait: PortWait
    let machineName: String?
    let ask: () -> Void

    private var machine: String { machineName ?? String(localized: "the project's machine") }

    var body: some View {
        ContentUnavailableView {
            Label {
                Text("localhost:\(String(wait.port)) is on \(machine)")
            } icon: {
                Image(lucide: wait.isAsked ? "hourglass" : "smartphone", size: 48)
            }
        } description: {
            Text(description)
        } actions: {
            switch wait {
            case .asked:
                ProgressView()
            case .notShared, .declined, .failed:
                Button(String(localized: "Ask \(machine)"), action: ask)
                    .buttonStyle(.glassProminent)
            }
        }
        .background(MobileStyle.surface)
    }

    private var description: String {
        switch wait {
        case .notShared:
            String(
                localized:
                    "A person on \(machine) shares this port with your phone in Ruimte there. Ask, and Ruimte there asks them."
            )
        case .asked:
            String(localized: "Waiting for a person on \(machine) to share it.")
        case .declined:
            String(localized: "Nobody on \(machine) shared it.")
        case .failed(_, let message):
            message
        }
    }
}

extension PortWait {
    fileprivate var isAsked: Bool {
        if case .asked = self { return true }
        return false
    }
}

private struct BrowserContent: UIViewRepresentable {
    let state: BrowserState
    let viewportInsets: UIEdgeInsets
    func makeCoordinator() -> Coordinator { Coordinator(state) }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        if let portStore = state.portStore {
            // A shared port's pages run in a store of their own, whose every connection goes to the proxy.
            configuration.websiteDataStore = portStore
            configuration.userContentController.addUserScript(
                WKUserScript(source: PortStandIn.pageScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        } else {
            // Browser pages keep the system's cookies but get no bridge into the machine or the app's credentials.
            configuration.websiteDataStore = .default()
        }
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        // Before a page draws, or when one is refused, the view shows the app's ground rather than a white sheet.
        view.isOpaque = false
        view.backgroundColor = MobileStyle.surfaceColor
        view.scrollView.backgroundColor = MobileStyle.surfaceColor
        view.scrollView.contentInsetAdjustmentBehavior = .never
        state.webView = view
        // The first page waits for the rules that keep a site from asking this phone's loopback for assets.
        Task { @MainActor in
            if let rules = await BrowserLoopback.compiledRules() { view.configuration.userContentController.add(rules) }
            state.attached()
        }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        view.scrollView.contentInset = viewportInsets
        view.scrollView.scrollIndicatorInsets = viewportInsets
        // The scroll inset only moves the page; the page's own fixed and sticky parts follow the layout viewport.
        view.obscuredContentInsets = viewportInsets
    }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        if coordinator.state.webView === view { coordinator.state.webView = nil }
    }
    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let state: BrowserState
        init(_ state: BrowserState) { self.state = state }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy
        {
            guard let url = action.request.url, ["http", "https", "about"].contains(url.scheme?.lowercased() ?? "")
            else { return .cancel }
            let mainFrame = action.targetFrame?.isMainFrame ?? true
            // Every navigation passes here: redirects, back and forward, links and frames included.
            if url.scheme?.lowercased() == "about" { return .allow }
            let onMachine = BrowserLoopback.isLoopback(url) || PortStandIn.isStandIn(url)
            if state.inPortMode {
                if PortStandIn.isStandIn(url), let port = PortStandIn.port(of: url),
                    state.site()?.grantID(forPort: port) != nil
                {
                    return .allow
                }
                // Another port asks the machine first; another site opens as an ordinary page of the phone.
                if mainFrame { state.open(url) }
                return mainFrame || onMachine ? .cancel : .allow
            }
            if onMachine {
                if mainFrame { state.open(url) }
                return .cancel
            }
            return .allow
        }
        func webView(
            _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
            for action: WKNavigationAction, windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if action.targetFrame == nil, let url = action.request.url, ["http", "https"].contains(url.scheme ?? "") {
                webView.load(action.request)
            }
            return nil
        }
        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            state.loading = true
            state.problem = nil
            state.refusalMark = state.site()?.refusals.count ?? 0
        }
        // Once a page draws, a page without a background of its own gets a browser's white canvas, as on the desktop,
        // instead of the app's ground behind its dark text.
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { webView.isOpaque = true }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { update(webView) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            report(error, webView)
        }
        func webView(
            _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error
        ) {
            report(error, webView)
        }
        /// Tapping a second link while the first page is still loading fails the first one as cancelled. Nobody
        /// walked into an error there, so the address bar says nothing about it.
        private func report(_ error: Error, _ webView: WKWebView) {
            if (error as? URLError)?.code != .cancelled {
                state.problem = error.localizedDescription
            }
            update(webView)
        }
        private func update(_ webView: WKWebView) {
            state.loading = false
            state.back = webView.canGoBack
            state.forward = webView.canGoForward
            if let url = webView.url { state.address = PortStandIn.shown(url).absoluteString }
        }
    }
}
