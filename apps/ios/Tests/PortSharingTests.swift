import CryptoKit
import RuimtePulsar
import RuimteTransport
import WebKit
import XCTest

@testable import Ruimte

final class PortHTTPTests: XCTestCase {
    private func text(_ data: Data) -> String { String(decoding: data, as: UTF8.self) }

    func testARequestNamesTheDevServerAsLocalhostAgainAndKeepsItsBody() throws {
        let exchange = PortHTTPExchange(port: 5173)
        let sent = try exchange.fromPage(
            Data(
                ("POST /api HTTP/1.1\r\nHost: localhost.test:5173\r\nOrigin: http://localhost.test:5173\r\n"
                    + "Referer: http://localhost.test:5173/form\r\nAuthorization: Bearer page\r\n"
                    + "Content-Length: 11\r\n\r\nhost=localh").utf8))
        let rest = try exchange.fromPage(Data("ost.testGET / HTTP/1.1\r\nHost: localhost.test:5173\r\n\r\n".utf8))

        XCTAssertEqual(
            text(sent),
            "POST /api HTTP/1.1\r\nHost: localhost:5173\r\nOrigin: http://localhost:5173\r\n"
                + "Referer: http://localhost:5173/form\r\nAuthorization: Bearer page\r\nContent-Length: 11\r\n\r\nhost=localh"
        )
        XCTAssertEqual(text(rest), "ost.testGET / HTTP/1.1\r\nHost: localhost:5173\r\n\r\n")
    }

    func testACompressedChunkedBodyPassesUntouchedAndARedirectNamesTheStandIn() throws {
        let exchange = PortHTTPExchange(port: 3000)
        _ = try exchange.fromPage(Data("GET / HTTP/1.1\r\nHost: localhost.test:3000\r\n\r\n".utf8))
        // Bytes of a gzip body that happen to spell the name the heads change.
        let body = Data([0x1f, 0x8b, 0x08]) + Data("localhost".utf8) + Data([0x00, 0xff])
        let head = "HTTP/1.1 302 Found\r\nLocation: http://localhost:3000/login\r\nContent-Encoding: gzip\r\n"
        let message =
            Data((head + "Transfer-Encoding: chunked\r\n\r\n\(String(body.count, radix: 16))\r\n").utf8) + body
            + Data("\r\n0\r\n\r\n".utf8)

        var received = Data()
        for byte in message { received += try exchange.fromService(Data([byte])) }

        let expectedHead =
            "HTTP/1.1 302 Found\r\nLocation: http://localhost.test:3000/login\r\nContent-Encoding: gzip\r\n"
            + "Transfer-Encoding: chunked\r\n\r\n"
        XCTAssertEqual(
            received,
            Data((expectedHead + "\(String(body.count, radix: 16))\r\n").utf8) + body + Data("\r\n0\r\n\r\n".utf8))
    }

    func testACookieScopedToLoopbackIsScopedToTheStandIn() throws {
        let exchange = PortHTTPExchange(port: 3000)
        _ = try exchange.fromPage(
            Data("POST /login HTTP/1.1\r\nHost: localhost.test:3000\r\nContent-Length: 0\r\n\r\n".utf8))
        let answer = try exchange.fromService(
            Data(
                ("HTTP/1.1 204 No Content\r\nSet-Cookie: session=abc; Path=/; Domain=localhost; HttpOnly\r\n"
                    + "Set-Cookie: domain=x; domain=.127.0.0.1\r\nSet-Cookie: other=1; Domain=example.com\r\n\r\n").utf8
            ))

        XCTAssertEqual(
            text(answer),
            "HTTP/1.1 204 No Content\r\nSet-Cookie: session=abc; Path=/; Domain=localhost.test; HttpOnly\r\n"
                + "Set-Cookie: domain=x; Domain=localhost.test\r\nSet-Cookie: other=1; Domain=example.com\r\n\r\n")
    }

    func testTheAnswerToAHeadCarriesNoBodyWhateverItsLengthSays() throws {
        let exchange = PortHTTPExchange(port: 3000)
        _ = try exchange.fromPage(
            Data("HEAD / HTTP/1.1\r\nHost: a\r\n\r\nGET /b HTTP/1.1\r\nHost: a\r\n\r\n".utf8))
        let answers = try exchange.fromService(
            Data(
                ("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nHTTP/1.1 301 Moved\r\nLocation: http://127.0.0.1:3000/c\r\n"
                    + "Content-Length: 0\r\n\r\n").utf8))

        XCTAssertEqual(
            text(answers),
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nHTTP/1.1 301 Moved\r\nLocation: http://localhost.test:3000/c\r\n"
                + "Content-Length: 0\r\n\r\n")
    }

    func testAWebSocketPassesAsItIsOnceTheProtocolSwitched() throws {
        let exchange = PortHTTPExchange(port: 5173)
        _ = try exchange.fromPage(
            Data(
                "GET /hmr HTTP/1.1\r\nHost: localhost.test:5173\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
                    .utf8))
        let switched = try exchange.fromService(
            Data(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n\u{81}\u{02}hi"
                    .utf8))
        let frame = Data([0x81, 0x85]) + Data("Host: localhost.test".utf8)

        XCTAssertTrue(text(switched).hasSuffix("\r\n\r\n\u{81}\u{02}hi"))
        XCTAssertEqual(try exchange.fromPage(frame), frame)
        XCTAssertEqual(try exchange.fromService(Data("HTTP/1.1 200".utf8)), Data("HTTP/1.1 200".utf8))
    }

    func testAnUnreadableHeadFailsTheExchange() {
        let exchange = PortHTTPExchange(port: 80)

        XCTAssertThrowsError(try exchange.fromPage(Data("nonsense\r\n\r\n".utf8)))
        XCTAssertThrowsError(try PortHTTPExchange(port: 80).fromPage(Data(repeating: 65, count: 70 * 1024)))
    }

    func testTheStandInShowsAsLocalhostAndOnlyLoopbackGetsOne() throws {
        let standIn = try XCTUnwrap(PortStandIn.standIn(for: URL(string: "http://127.0.0.1:5173/a?b=1#c")!))

        XCTAssertEqual(standIn.absoluteString, "http://localhost.test:5173/a?b=1#c")
        XCTAssertEqual(PortStandIn.shown(standIn).absoluteString, "http://localhost:5173/a?b=1#c")
        XCTAssertNil(PortStandIn.standIn(for: URL(string: "https://example.com/")!))
        XCTAssertFalse(BrowserLoopback.isLoopback(standIn))
        XCTAssertEqual(PortStandIn.port(of: URL(string: "http://localhost/")!), 80)
        XCTAssertNil(PortStandIn.port(of: URL(string: "https://localhost/")!))
    }
}

final class PortProxyParsingTests: XCTestCase {
    func testReadsTheCredentialOnlyOnceAllOfItArrived() throws {
        let whole = Data([1, 3]) + Data("abc".utf8) + Data([2]) + Data("pw".utf8) + Data([9])

        XCTAssertNil(PortProxyConnection.credential(in: whole.prefix(6)))
        let (user, secret, length) = try XCTUnwrap(PortProxyConnection.credential(in: whole))
        XCTAssertEqual(user, "abc")
        XCTAssertEqual(secret, "pw")
        XCTAssertEqual(length, 8)
    }

    func testReadsAConnectRequestByNameOrAddress() {
        let name = Data([5, 1, 0, 3, 14]) + Data("localhost.test".utf8) + Data([0x14, 0x35])

        XCTAssertNil(PortProxyConnection.connectRequest(in: name.dropLast()))
        XCTAssertEqual(
            PortProxyConnection.connectRequest(in: name),
            .init(command: 1, host: "localhost.test", port: 5173, length: name.count))
        XCTAssertEqual(
            PortProxyConnection.connectRequest(in: Data([5, 1, 0, 1, 127, 0, 0, 1, 0, 80])),
            .init(command: 1, host: "127.0.0.1", port: 80, length: 10))
    }
}

/// A machine that lets devices open its local servers while `opens` holds, and answers the streams as a small dev
/// server would, in memory.
@MainActor private final class FakePortMachine: MachineRequesting, MachineFeatures {
    var sent: [(WireRequest, JSONValue)] = []
    var hosts: [String] = []
    var paths: [String] = []
    var credited: [Int] = []
    var opens = true
    var page = "<html><body>hello</body></html>"
    private var handlers: [WireEvent: [UUID: @MainActor @Sendable (JSONValue) -> Void]] = [:]
    private var incoming: [String: Data] = [:]
    private var offsets: [String: Int] = [:]

    func answers(_ type: WireRequest) -> Bool { true }

    func request(_ type: WireRequest, payload: JSONValue) async throws -> JSONValue {
        sent.append((type, payload))
        let stream = payload["streamId"]?.stringValue ?? ""
        switch type {
        case .endpointInfo: return .object(["devicesOpenLocalServers": .bool(opens)])
        case .portOpen: return .object(["window": .number(262_144)])
        case .portWrite:
            let data = Data(base64Encoded: payload["data"]?.stringValue ?? "") ?? Data()
            incoming[stream, default: Data()].append(data)
            let total = Int(payload["offset"]?.numberValue ?? 0) + data.count
            Task { @MainActor in self.serve(stream) }
            return .object(["flushed": .number(Double(total))])
        case .portCredit:
            credited.append(Int(payload["offset"]?.numberValue ?? 0))
            return .object([:])
        default: return .object([:])
        }
    }

    func subscribe(_ event: WireEvent, handler: @escaping @MainActor @Sendable (JSONValue) -> Void) -> () -> Void {
        let id = UUID()
        handlers[event, default: [:]][id] = handler
        return { [weak self] in self?.handlers[event]?[id] = nil }
    }

    func emit(_ event: WireEvent, _ payload: JSONValue) {
        for handler in Array((handlers[event] ?? [:]).values) { handler(payload) }
    }

    func send(_ stream: String, _ data: Data) {
        let offset = offsets[stream, default: 0]
        offsets[stream] = offset + data.count
        emit(
            .portData,
            .object([
                "streamId": .string(stream), "offset": .number(Double(offset)),
                "data": .string(data.base64EncodedString()),
            ]))
    }

    private func serve(_ stream: String) {
        guard let buffer = incoming[stream], let end = buffer.range(of: Data("\r\n\r\n".utf8)) else { return }
        let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
        incoming[stream] = Data(buffer[end.upperBound...])
        let lines = head.components(separatedBy: "\r\n")
        let path = lines[0].split(separator: " ")[1]
        paths.append(String(path))
        let fields = Dictionary(
            lines.dropFirst().compactMap { line -> (String, String)? in
                guard let colon = line.firstIndex(of: ":") else { return nil }
                return (
                    line[..<colon].lowercased(), line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                )
            }, uniquingKeysWith: { first, _ in first })
        hosts.append(fields["host"] ?? "")
        if let key = fields["sec-websocket-key"] {
            let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8)))
                .base64EncodedString()
            send(
                stream,
                Data(
                    ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: \(accept)\r\n\r\n").utf8))
            return
        }
        let body = path == "/api" ? "{\"ok\":true}" : page
        send(
            stream,
            Data("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)".utf8)
        )
        serve(stream)
    }
}

@MainActor final class PortSiteTests: XCTestCase {
    func testFollowsTheMachineSwitchFromItsInfoAndItsChanges() async throws {
        let machine = FakePortMachine()
        machine.opens = false
        let site = PortSite.of(client: machine, machineID: "machine-switch", projectID: "project-1")
        for _ in 0..<50 where !site.loaded { try await Task.sleep(for: .milliseconds(10)) }

        XCTAssertFalse(site.opensLocalServers)

        machine.emit(.endpointChanged, .object(["label": .string("Studio")]))
        XCTAssertFalse(site.opensLocalServers, "A change that does not name the switch leaves it")
        machine.emit(.endpointChanged, .object(["devicesOpenLocalServers": .bool(true)]))
        XCTAssertTrue(site.opensLocalServers)
    }
}

@MainActor final class PortStreamTests: XCTestCase {
    func testCreditsTheMachineOnlyForWhatThePageTookAndEndsOnALostByte() async throws {
        let machine = FakePortMachine()
        let hub = PortStreamHub(client: machine)
        let reader = Reader()
        let stream = try await hub.open(port: 5173, reader: reader)

        XCTAssertEqual(machine.sent.first { $0.0 == .portOpen }?.1["port"]?.numberValue, 5173)

        machine.send(stream.id, Data(repeating: 1, count: 20_000))
        XCTAssertEqual(reader.bytes, 20_000)
        stream.consumed(10_000)
        stream.consumed(10_000)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(machine.credited, [20_000])

        machine.emit(
            .portData, .object(["streamId": .string(stream.id), "offset": .number(1), "data": .string("AA==")]))
        XCTAssertEqual(reader.endings, ["Bytes of the page were lost on the way."])
        XCTAssertEqual(hub.count, 0)
    }

    func testWritesFollowOneAnotherAtTheirOffsets() async throws {
        let machine = FakePortMachine()
        let hub = PortStreamHub(client: machine)
        let stream = try await hub.open(port: 5173, reader: Reader())

        stream.write(Data(repeating: 2, count: 40_000))
        for _ in 0..<50 where machine.sent.filter({ $0.0 == .portWrite }).count < 3 {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertEqual(
            machine.sent.filter { $0.0 == .portWrite }.map { Int($0.1["offset"]?.numberValue ?? -1) },
            [0, 16_384, 32_768])
    }

    @MainActor private final class Reader: PortStreamReader {
        var bytes = 0
        var endings: [String?] = []
        func received(_ data: Data) { bytes += data.count }
        func ended(_ reason: String?) { endings.append(reason) }
        func drained() {}
    }
}

/// A real web view on the simulator, sent through the proxy to a machine that answers in memory: the page, a fetch and a
/// WebSocket that its script names on `localhost`, and an asset of another site that the proxy refuses.
@MainActor final class PortProxyWebKitTests: XCTestCase, WKNavigationDelegate {
    func testAPageOfASharedPortLoadsThroughTheProxyWithItsScriptsAndSocket() async throws {
        let machine = FakePortMachine()
        machine.page = """
            <html><body><img src="http://example.com/x.png"><script>
            fetch('http://localhost:5173/api').then((answer) => answer.json()).then((body) => {
                const socket = new WebSocket('ws://localhost:5173/hmr');
                socket.onopen = () => { document.title = body.ok ? 'all-through' : 'no-body'; };
                socket.onerror = () => { document.title = 'socket-failed'; };
            }).catch(() => { document.title = 'fetch-failed'; });
            </script></body></html>
            """
        let site = PortSite.of(client: machine, machineID: "machine-test", projectID: "project-1")
        for _ in 0..<50 where !site.loaded { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(site.opensLocalServers)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = try await site.dataStore()
        configuration.userContentController.addUserScript(
            WKUserScript(source: PortStandIn.pageScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: configuration)
        view.load(URLRequest(url: URL(string: "http://localhost.test:5173/")!))

        var title = ""
        for _ in 0..<500 {
            title = view.title ?? ""
            if ["all-through", "no-body", "socket-failed", "fetch-failed"].contains(title) { break }
            try await Task.sleep(for: .milliseconds(20))
        }

        XCTAssertEqual(title, "all-through")
        XCTAssertEqual(Set(machine.hosts), ["localhost:5173"])
        XCTAssertTrue(machine.paths.contains("/api"))
        XCTAssertTrue(machine.paths.contains("/hmr"))
        XCTAssertTrue(site.refusals.contains("example.com"), "\(site.refusals)")
    }
}
