import Foundation
import Network
import RuimteTransport

/// What the proxy asks of the shared ports of one project on one machine.
@MainActor protocol PortProxyHost: AnyObject {
    /// The grant of this project for a port, or nil when nobody on the machine shared it.
    func grantID(forPort port: Int) -> String?
    var hub: PortStreamHub { get }
    /// A page asked for an address the proxy does not carry: another site, or a port nobody shared.
    func refused(_ address: String)
}

/// A SOCKS5 listener on this phone's loopback that a browser page's data store sends every connection to. It carries
/// only the stand-in name on a port the machine shared, each connection as one `port.*` stream over the machine link,
/// and refuses everything else, so a page of a shared port never reaches another site or this phone's own loopback.
/// A secret only this app knows guards it from other processes on the phone. Runs on the main queue, where the machine
/// link lives too.
@MainActor final class PortProxy {
    let username = "ruimte"
    let password = UUID().uuidString
    private weak var host: PortProxyHost?
    private var listener: NWListener?
    private(set) var port: UInt16?
    private var connections: [ObjectIdentifier: PortProxyConnection] = [:]
    private var waiting: [CheckedContinuation<UInt16, Error>] = []

    init(host: PortProxyHost) { self.host = host }

    /// The port it listens on, starting it first or again when iOS took it down. A restart asks for the same port,
    /// since the data store was told that one.
    func listening() async throws -> UInt16 {
        if let port, listener?.state == .ready { return port }
        return try await withCheckedThrowingContinuation { continuation in
            waiting.append(continuation)
            if waiting.count == 1 { start() }
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        for connection in Array(connections.values) { connection.close() }
        connections.removeAll()
    }

    private func start() {
        listener?.cancel()
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = .hostPort(
            host: "127.0.0.1", port: port.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any)
        let listener: NWListener
        do {
            listener = try NWListener(using: parameters)
        } catch {
            return settle(.failure(error))
        }
        self.listener = listener
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            MainActor.assumeIsolated {
                guard let self, let listener, self.listener === listener else { return }
                switch state {
                case .ready:
                    if let port = listener.port?.rawValue {
                        self.port = port
                        self.settle(.success(port))
                    }
                case .failed(let error):
                    self.listener = nil
                    self.settle(.failure(error))
                default: break
                }
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            MainActor.assumeIsolated {
                guard let self, let host = self.host else { return connection.cancel() }
                let proxied = PortProxyConnection(
                    connection: connection, host: host, username: self.username, password: self.password)
                let key = ObjectIdentifier(proxied)
                proxied.onClose = { [weak self] in self?.connections[key] = nil }
                self.connections[key] = proxied
                proxied.start()
            }
        }
        listener.start(queue: .main)
    }

    private func settle(_ result: Result<UInt16, Error>) {
        let waiting = self.waiting
        self.waiting = []
        for continuation in waiting { continuation.resume(with: result) }
    }
}

/// One connection of the page: the SOCKS5 handshake with the secret, then HTTP both ways over one stream.
@MainActor final class PortProxyConnection: PortStreamReader {
    private enum Phase {
        case greeting
        case credential
        case request
        case connecting
        case open
        case closed
    }

    /// Bytes of the page that may wait for the machine before the page is read no further.
    private static let pendingLimit = 512 * 1024

    private let connection: NWConnection
    private weak var host: PortProxyHost?
    private let username: String
    private let password: String
    private var phase = Phase.greeting
    private var received = Data()
    private var stream: PortStream?
    private var exchange: PortHTTPExchange?
    private var readingPaused = false
    private var sawBytes = false
    var onClose: (() -> Void)?

    init(connection: NWConnection, host: PortProxyHost, username: String, password: String) {
        self.connection = connection
        self.host = host
        self.username = username
        self.password = password
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated {
                switch state {
                case .failed, .cancelled: self?.close()
                default: break
                }
            }
        }
        connection.start(queue: .main)
        read()
    }

    func close() {
        guard phase != .closed else { return }
        phase = .closed
        stream?.close()
        stream = nil
        connection.cancel()
        onClose?()
        onClose = nil
    }

    private func read() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) {
            [weak self] data, _, complete, error in
            MainActor.assumeIsolated { self?.took(data, complete: complete || error != nil) }
        }
    }

    private func took(_ data: Data?, complete: Bool) {
        guard phase != .closed else { return }
        if let data, !data.isEmpty {
            if phase == .open {
                forward(data)
            } else {
                received.append(data)
                handshake()
            }
        }
        if complete {
            if phase == .open, let stream { stream.closeWrite() } else { close() }
            return
        }
        if phase == .open && readingPaused { return }
        if phase != .connecting && phase != .closed { read() }
    }

    private func handshake() {
        switch phase {
        case .greeting:
            guard received.count >= 2, received.count >= 2 + Int(received[received.startIndex + 1]) else { return }
            let count = Int(received[received.startIndex + 1])
            let methods = received.dropFirst(2).prefix(count)
            guard received[received.startIndex] == 5, methods.contains(2) else {
                return finish(Data([5, 0xff]))
            }
            received.removeFirst(2 + count)
            connection.send(content: Data([5, 2]), completion: .idempotent)
            phase = .credential
            handshake()
        case .credential:
            guard let (user, secret, length) = Self.credential(in: received) else { return }
            received.removeFirst(length)
            guard user == username, secret == password else { return finish(Data([1, 1])) }
            connection.send(content: Data([1, 0]), completion: .idempotent)
            phase = .request
            handshake()
        case .request:
            guard let request = Self.connectRequest(in: received) else { return }
            received.removeFirst(request.length)
            guard request.command == 1 else { return finish(Self.reply(7)) }
            guard request.host.lowercased() == PortStandIn.host else {
                host?.refused(request.host)
                return finish(Self.reply(2))
            }
            guard let grant = host?.grantID(forPort: request.port) else {
                host?.refused("localhost:\(request.port)")
                return finish(Self.reply(2))
            }
            phase = .connecting
            open(grant: grant, port: request.port)
        default: break
        }
    }

    private func open(grant: String, port: Int) {
        guard let hub = host?.hub else { return close() }
        // Held until the machine answered, so a page that went meanwhile still closes the stream it opened.
        Task { [self] in
            do {
                let stream = try await hub.open(grantId: grant, reader: self)
                guard self.phase == .connecting else { return stream.close() }
                self.stream = stream
                self.exchange = PortHTTPExchange(port: port)
                self.phase = .open
                self.connection.send(content: Self.reply(0), completion: .idempotent)
                if !self.received.isEmpty {
                    let early = self.received
                    self.received = Data()
                    self.forward(early)
                }
                self.read()
            } catch {
                if self.phase == .connecting { self.finish(Self.reply(5)) }
            }
        }
    }

    /// The page's bytes toward the dev server. A TLS handshake is refused, since the first release carries HTTP only.
    private func forward(_ data: Data) {
        guard let stream, let exchange else { return close() }
        if !sawBytes && data.first == 0x16 {
            host?.refused("https://localhost:\(exchange.port)")
            return close()
        }
        sawBytes = true
        do {
            let out = try exchange.fromPage(data)
            if !out.isEmpty { stream.write(out) }
            readingPaused = stream.pendingBytes > Self.pendingLimit
        } catch {
            close()
        }
    }

    func received(_ data: Data) {
        guard phase == .open, let exchange, let stream else { return }
        let out: Data
        do {
            out = try exchange.fromService(data)
        } catch {
            return close()
        }
        let count = data.count
        connection.send(
            content: out,
            completion: .contentProcessed { error in
                MainActor.assumeIsolated {
                    if error == nil { stream.consumed(count) }
                }
            })
    }

    func drained() {
        guard phase == .open, readingPaused, let stream, stream.pendingBytes <= Self.pendingLimit else { return }
        readingPaused = false
        read()
    }

    func ended(_ reason: String?) {
        guard phase != .closed else { return }
        stream = nil
        if reason == nil {
            connection.send(
                content: nil, contentContext: .finalMessage, isComplete: true,
                completion: .contentProcessed { [weak self] _ in MainActor.assumeIsolated { self?.close() } })
        } else {
            close()
        }
    }

    private func finish(_ data: Data) {
        phase = .closed
        stream?.close()
        connection.send(
            content: data, contentContext: .finalMessage, isComplete: true,
            completion: .contentProcessed { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.connection.cancel()
                    self?.onClose?()
                    self?.onClose = nil
                }
            })
    }

    static func reply(_ code: UInt8) -> Data { Data([5, code, 0, 1, 0, 0, 0, 0, 0, 0]) }

    /// RFC 1929: the user name and password, and how many bytes they took; nil until all of it arrived.
    nonisolated static func credential(in data: Data) -> (String, String, Int)? {
        let bytes = [UInt8](data)
        guard bytes.count >= 2 else { return nil }
        let userLength = Int(bytes[1])
        guard bytes.count >= 2 + userLength + 1 else { return nil }
        let secretLength = Int(bytes[2 + userLength])
        let total = 3 + userLength + secretLength
        guard bytes.count >= total else { return nil }
        let user = String(decoding: bytes[2..<(2 + userLength)], as: UTF8.self)
        let secret = String(decoding: bytes[(3 + userLength)..<total], as: UTF8.self)
        return (user, secret, total)
    }

    struct ConnectRequest: Equatable {
        let command: UInt8
        let host: String
        let port: Int
        let length: Int
    }

    /// RFC 1928: what the page asks to reach; nil until all of it arrived. An address is named as WebKit gave it.
    nonisolated static func connectRequest(in data: Data) -> ConnectRequest? {
        let bytes = [UInt8](data)
        guard bytes.count >= 5 else { return nil }
        let addressLength: Int
        switch bytes[3] {
        case 1: addressLength = 4
        case 4: addressLength = 16
        case 3: addressLength = 1 + Int(bytes[4])
        default: return ConnectRequest(command: 0, host: "", port: 0, length: bytes.count)
        }
        let end = 4 + addressLength + 2
        guard bytes.count >= end else { return nil }
        let address = Array(bytes[4..<(4 + addressLength)])
        let host: String
        switch bytes[3] {
        case 1: host = address.map(String.init).joined(separator: ".")
        case 4: host = IPv6Address(Data(address)).map { "\($0)" } ?? "::"
        default: host = String(decoding: address.dropFirst(), as: UTF8.self)
        }
        return ConnectRequest(
            command: bytes[1], host: host, port: Int(bytes[end - 2]) << 8 | Int(bytes[end - 1]), length: end)
    }
}
