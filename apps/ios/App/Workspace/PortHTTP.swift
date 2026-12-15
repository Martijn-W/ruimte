import Foundation

/// The name a page of the machine's local server runs under on this phone. WebKit on a device never hands a loopback address to a
/// proxy, so the page loads under this name instead, which the proxy carries to the port on the project's machine. The
/// address bar still says `localhost`.
enum PortStandIn {
    static let host = "localhost.test"

    /// The address on this phone for a loopback address of the project's machine; nil for any other.
    static func standIn(for url: URL) -> URL? {
        guard BrowserLoopback.isLoopback(url) else { return nil }
        return replacingHost(of: url, with: host)
    }

    /// The address as it is on the machine, for the address bar, a link to copy and the subtitle.
    static func shown(_ url: URL) -> URL {
        guard isStandIn(url) else { return url }
        return replacingHost(of: url, with: "localhost") ?? url
    }

    static func isStandIn(_ url: URL) -> Bool {
        url.host(percentEncoded: false)?.lowercased() == host
    }

    /// The port of an `http` address, the default one included; nil for another scheme.
    static func port(of url: URL) -> Int? {
        guard url.scheme?.lowercased() == "http" else { return nil }
        return url.port ?? 80
    }

    private static func replacingHost(of url: URL, with host: String) -> URL? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        components.host = host
        return components.url
    }

    /// Runs in every frame before the page's own scripts, so a script that names `localhost` itself (a fetch, an
    /// XMLHttpRequest, a WebSocket, an EventSource or a beacon) reaches the stand-in, which the proxy carries, rather
    /// than this phone's loopback, which the content rules refuse. Markup that names `localhost` absolutely is left alone.
    static let pageScript = """
        (() => {
            const standIn = '\(host)';
            const loopback = (name) => {
                const host = name.toLowerCase().replace(/\\.$/, '').replace(/^\\[|\\]$/g, '');
                return host === 'localhost' || host.endsWith('.localhost') || /^127\\./.test(host) || host === '::1';
            };
            const mapped = (input) => {
                try {
                    const url = new URL(String(input), location.href);
                    if (!loopback(url.hostname)) { return input; }
                    url.hostname = standIn;
                    return url.toString();
                } catch (error) {
                    return input;
                }
            };
            const original = window.fetch;
            if (original) {
                window.fetch = function (input, init) {
                    if (input instanceof Request) {
                        const target = mapped(input.url);
                        return original.call(this, target === input.url ? input : new Request(target, input), init);
                    }
                    return original.call(this, mapped(input), init);
                };
            }
            const open = XMLHttpRequest.prototype.open;
            XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                return open.call(this, method, mapped(url), ...rest);
            };
            for (const name of ['WebSocket', 'EventSource']) {
                const Original = window[name];
                if (!Original) { continue; }
                const Wrapped = function (url, ...rest) { return new Original(mapped(url), ...rest); };
                Wrapped.prototype = Original.prototype;
                Object.assign(Wrapped, Original);
                for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
                    if (key in Original) { Object.defineProperty(Wrapped, key, { value: Original[key] }); }
                }
                window[name] = Wrapped;
            }
            if (navigator.sendBeacon) {
                const beacon = navigator.sendBeacon.bind(navigator);
                navigator.sendBeacon = (url, data) => beacon(mapped(url), data);
            }
        })();
        """
}

/// What crosses the proxy between the page and the dev server, as HTTP/1.1. Only heads change: the page's requests name
/// the dev server as `localhost` again, and an answer that names loopback names the stand-in. Bodies pass untouched,
/// compressed or not, so nothing needs to be unpacked or counted again. After a switch of protocols (a WebSocket) the
/// bytes pass as they are.
final class PortHTTPExchange {
    enum Failure: Error, Equatable {
        case headTooLarge
        case unreadable(String)
    }

    let port: Int
    private(set) var toService: PortHTTPDirection
    private(set) var toPage: PortHTTPDirection
    /// The methods of the requests whose answers have not begun, since the answer to a HEAD carries no body.
    private var methods: [String] = []

    init(port: Int) {
        self.port = port
        toService = PortHTTPDirection(isRequest: true)
        toPage = PortHTTPDirection(isRequest: false)
    }

    /// The bytes the page sent, as the dev server should get them.
    func fromPage(_ data: Data) throws -> Data {
        try toService.feed(data) { head in
            methods.append(head.method)
            return head.rewrittenRequest(port: port)
        }
    }

    /// The bytes the dev server sent, as the page should get them.
    func fromService(_ data: Data) throws -> Data {
        var switched = false
        let out = try toPage.feed(data) { head in
            if head.status == 101 {
                switched = true
            } else if !(100..<200).contains(head.status) {
                head.answersHead = methods.isEmpty ? false : methods.removeFirst() == "HEAD"
            }
            return head.rewrittenResponse()
        }
        if switched { toService.becomeOpaque() }
        return out
    }
}

/// One direction of an exchange: heads to read and rewrite, then a body by its framing, then the next head.
struct PortHTTPDirection {
    static let maximumHead = 64 * 1024

    private enum State {
        case head
        case body(remaining: Int)
        case chunkSize
        case chunkData(remaining: Int)
        case chunkEnd
        case trailers
        case untilClose
        case opaque
    }

    let isRequest: Bool
    private var state = State.head
    private var buffer = Data()

    init(isRequest: Bool) { self.isRequest = isRequest }

    var isOpaque: Bool {
        if case .opaque = state { return true }
        return false
    }

    mutating func becomeOpaque() {
        state = .opaque
    }

    mutating func feed(_ data: Data, rewrite: (inout PortHTTPHead) throws -> Data) throws -> Data {
        buffer.append(data)
        var out = Data()
        while !buffer.isEmpty {
            switch state {
            case .opaque, .untilClose:
                out.append(buffer)
                buffer.removeAll()
            case .head:
                guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else {
                    if buffer.count > Self.maximumHead { throw PortHTTPExchange.Failure.headTooLarge }
                    return out
                }
                var head = try PortHTTPHead(Data(buffer[buffer.startIndex..<end.upperBound]), isRequest: isRequest)
                buffer.removeSubrange(buffer.startIndex..<end.upperBound)
                out.append(try rewrite(&head))
                state = try nextState(after: head)
            case .body(let remaining):
                let take = min(remaining, buffer.count)
                out.append(buffer.prefix(take))
                buffer.removeFirst(take)
                state = remaining - take == 0 ? .head : .body(remaining: remaining - take)
            case .chunkSize:
                guard let line = takeLine(into: &out) else { return out }
                let digits = line.split(separator: ";", maxSplits: 1).first.map(String.init) ?? ""
                guard let size = Int(digits.trimmingCharacters(in: .whitespaces), radix: 16), size >= 0 else {
                    throw PortHTTPExchange.Failure.unreadable("a chunk size")
                }
                state = size == 0 ? .trailers : .chunkData(remaining: size)
            case .chunkData(let remaining):
                let take = min(remaining, buffer.count)
                out.append(buffer.prefix(take))
                buffer.removeFirst(take)
                state = remaining - take == 0 ? .chunkEnd : .chunkData(remaining: remaining - take)
            case .chunkEnd:
                guard let line = takeLine(into: &out) else { return out }
                guard line.isEmpty else { throw PortHTTPExchange.Failure.unreadable("the end of a chunk") }
                state = .chunkSize
            case .trailers:
                guard let line = takeLine(into: &out) else { return out }
                if line.isEmpty { state = .head }
            }
        }
        return out
    }

    /// One line up to CRLF, passed on as it came; nil until the whole line is here.
    private mutating func takeLine(into out: inout Data) -> String? {
        guard let end = buffer.range(of: Data("\r\n".utf8)) else { return nil }
        let line = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
        out.append(buffer[buffer.startIndex..<end.upperBound])
        buffer.removeSubrange(buffer.startIndex..<end.upperBound)
        return line
    }

    private func nextState(after head: PortHTTPHead) throws -> State {
        if isRequest {
            if head.wantsUpgrade { return .opaque }
        } else {
            if head.status == 101 { return .opaque }
            if (100..<200).contains(head.status) || head.status == 204 || head.status == 304 || head.answersHead {
                return .head
            }
        }
        if let encoding = head.value("transfer-encoding") {
            guard encoding.lowercased().split(separator: ",").last?.trimmingCharacters(in: .whitespaces) == "chunked"
            else {
                if isRequest { throw PortHTTPExchange.Failure.unreadable("the body of a request") }
                return .untilClose
            }
            return .chunkSize
        }
        if let length = head.value("content-length") {
            guard let count = Int(length.trimmingCharacters(in: .whitespaces)), count >= 0 else {
                throw PortHTTPExchange.Failure.unreadable("a content length")
            }
            return count == 0 ? .head : .body(remaining: count)
        }
        return isRequest ? .head : .untilClose
    }
}

/// The start line and fields of one HTTP/1.1 message.
struct PortHTTPHead {
    var startLine: String
    var fields: [(name: String, value: String)]
    /// For an answer: whether its request was a HEAD, which leaves it without a body whatever its fields say.
    var answersHead = false

    init(_ data: Data, isRequest: Bool) throws {
        let text = String(decoding: data, as: UTF8.self)
        var lines = text.components(separatedBy: "\r\n").filter { !$0.isEmpty }
        guard !lines.isEmpty else { throw PortHTTPExchange.Failure.unreadable("an empty head") }
        startLine = lines.removeFirst()
        fields = try lines.map { line in
            guard let colon = line.firstIndex(of: ":") else { throw PortHTTPExchange.Failure.unreadable("a field") }
            let name = String(line[..<colon])
            guard !name.isEmpty, !name.contains(" ") else { throw PortHTTPExchange.Failure.unreadable("a field name") }
            return (name, line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces))
        }
        if isRequest {
            guard startLine.split(separator: " ").count == 3 else {
                throw PortHTTPExchange.Failure.unreadable("a request line")
            }
        } else {
            guard startLine.hasPrefix("HTTP/"), status > 0 else {
                throw PortHTTPExchange.Failure.unreadable("a status line")
            }
        }
    }

    var method: String { startLine.split(separator: " ").first.map(String.init) ?? "" }

    var status: Int {
        let parts = startLine.split(separator: " ")
        return parts.count > 1 ? Int(parts[1]) ?? 0 : 0
    }

    var wantsUpgrade: Bool {
        value("upgrade") != nil && (value("connection")?.lowercased().contains("upgrade") ?? false)
    }

    func value(_ name: String) -> String? {
        fields.first { $0.name.lowercased() == name }?.value
    }

    /// The request as the dev server expects it from its own machine: `Host` is `localhost` again, and an `Origin` or
    /// `Referer` of the stand-in is the same address on `localhost`.
    func rewrittenRequest(port: Int) -> Data {
        var copy = self
        copy.fields = fields.compactMap { field in
            switch field.name.lowercased() {
            case "host": return (field.name, port == 80 ? "localhost" : "localhost:\(port)")
            case "origin", "referer":
                return (field.name, Self.swap(field.value, from: PortStandIn.host, to: "localhost"))
            case "proxy-authorization", "proxy-connection": return nil
            default: return field
            }
        }
        return copy.serialized
    }

    /// The answer as the page on this phone expects it: an address on loopback that the dev server writes into
    /// `Location` or `Access-Control-Allow-Origin` names the stand-in.
    func rewrittenResponse() -> Data {
        var copy = self
        copy.fields = fields.map { field in
            switch field.name.lowercased() {
            case "location", "content-location", "access-control-allow-origin":
                return (field.name, Self.standInAddress(field.value))
            case "set-cookie": return (field.name, Self.standInCookie(field.value))
            default: return field
            }
        }
        return copy.serialized
    }

    /// A cookie the dev server scopes to loopback is scoped to the stand-in, or WebKit drops it and a sign-in never
    /// sticks. The first part is the cookie's own name and value, never an attribute.
    private static func standInCookie(_ value: String) -> String {
        let loopback: Set<String> = ["localhost", "127.0.0.1", "[::1]", "::1"]
        let parts = value.split(separator: ";", omittingEmptySubsequences: false)
        return parts.enumerated().map { index, part in
            let attribute = part.trimmingCharacters(in: .whitespaces)
            guard index > 0, let equals = attribute.firstIndex(of: "="),
                attribute[..<equals].trimmingCharacters(in: .whitespaces).lowercased() == "domain"
            else { return String(part) }
            let domain = attribute[attribute.index(after: equals)...].trimmingCharacters(in: .whitespaces)
            let bare = domain.hasPrefix(".") ? String(domain.dropFirst()) : domain
            guard loopback.contains(bare.lowercased()) else { return String(part) }
            return " Domain=\(PortStandIn.host)"
        }.joined(separator: ";")
    }

    private var serialized: Data {
        Data((([startLine] + fields.map { "\($0.name): \($0.value)" }).joined(separator: "\r\n") + "\r\n\r\n").utf8)
    }

    private static func swap(_ value: String, from: String, to: String) -> String {
        guard let url = URL(string: value), url.host(percentEncoded: false)?.lowercased() == from,
            var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return value }
        components.host = to
        return components.string ?? value
    }

    private static func standInAddress(_ value: String) -> String {
        guard let url = URL(string: value), url.scheme != nil, let standIn = PortStandIn.standIn(for: url) else {
            return value
        }
        return standIn.absoluteString
    }
}
