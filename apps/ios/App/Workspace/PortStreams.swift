import Foundation
import RuimtePulsar
import RuimteTransport

/// What a stream hands whoever reads it: the dev server's bytes, and its end with the sentence to tell a person, or
/// nil when the dev server simply finished.
@MainActor protocol PortStreamReader: AnyObject {
    func received(_ data: Data)
    func ended(_ reason: String?)
    /// A write reached the dev server, so the page may be read further.
    func drained()
}

/// One stream to a local server of the machine as this phone holds it. Writes are cut into chunks and pipelined within the window the
/// machine granted, and the bytes that come back are credited only once the page took them. Offsets are checked both
/// ways, so a lost byte ends the stream instead of reaching a page as a hole. A write is never sent twice.
@MainActor final class PortStream {
    static let chunkBytes = 16 * 1024
    /// The consumed bytes that pile up before the machine hears of them, a sixteenth of its window.
    static let creditStep = 16 * 1024

    let id = "s-\(UUID().uuidString.lowercased())"
    private unowned let hub: PortStreamHub
    weak var reader: PortStreamReader?
    private var window = 256 * 1024
    private var sent = 0
    private var flushed = 0
    private var queue: [Data] = []
    private var received = 0
    private var consumedTotal = 0
    private var credited = 0
    private var opened = false
    private var writing = false
    private(set) var isEnded = false
    private var wantsShut = false
    private var shutSent = false

    fileprivate init(hub: PortStreamHub) { self.hub = hub }

    fileprivate func start(port: Int) async throws {
        let answer = try await hub.client.request(
            .portOpen, payload: .object(["streamId": .string(id), "port": .number(Double(port))]))
        if let granted = answer["window"]?.numberValue, granted > 0 { window = Int(granted) }
        opened = true
        pump()
    }

    /// The page's bytes that wait here or on their way to the dev server.
    var pendingBytes: Int { queue.reduce(sent - flushed) { $0 + $1.count } }

    func write(_ data: Data) {
        guard !isEnded, !wantsShut, !data.isEmpty else { return }
        var at = data.startIndex
        while at < data.endIndex {
            let end = data.index(at, offsetBy: Self.chunkBytes, limitedBy: data.endIndex) ?? data.endIndex
            queue.append(Data(data[at..<end]))
            at = end
        }
        pump()
    }

    /// The page took this many more bytes, which frees window on the machine once enough piled up.
    func consumed(_ count: Int) {
        consumedTotal += count
        guard !isEnded, consumedTotal - credited >= Self.creditStep else { return }
        credited = consumedTotal
        let payload = JSONValue.object(["streamId": .string(id), "offset": .number(Double(credited))])
        Task { [hub] in _ = try? await hub.client.request(.portCredit, payload: payload) }
    }

    /// The page is done sending; the answer keeps coming.
    func closeWrite() {
        guard !isEnded, !wantsShut else { return }
        wantsShut = true
        pump()
    }

    func close() {
        guard !isEnded else { return }
        isEnded = true
        hub.forget(id)
        guard opened else { return }
        let payload = JSONValue.object(["streamId": .string(id)])
        Task { [hub] in _ = try? await hub.client.request(.portClose, payload: payload) }
    }

    fileprivate func arrived(offset: Int, base64: String) {
        guard !isEnded else { return }
        guard offset == received, let data = Data(base64Encoded: base64) else {
            return fail(String(localized: "Bytes of the page were lost on the way."))
        }
        received += data.count
        reader?.received(data)
    }

    fileprivate func finished(offset: Int, reason: String, message: String?) {
        guard !isEnded else { return }
        guard offset == received else { return fail(String(localized: "Bytes of the page were lost on the way.")) }
        isEnded = true
        hub.forget(id)
        let quiet = reason == "eof" || reason == "closed"
        reader?.ended(quiet ? nil : message ?? String(localized: "The connection to the page ended."))
    }

    fileprivate func abort(_ reason: String) {
        fail(reason, tell: false)
    }

    /// One write is on its way at a time: two tasks give no promise which one sends first, and a write that arrives
    /// out of order ends the stream. A page sends little next to what it gets back, so this costs little.
    private func pump() {
        if opened, !isEnded, !writing, let chunk = queue.first, sent - flushed + chunk.count <= window {
            queue.removeFirst()
            writing = true
            let offset = sent
            sent += chunk.count
            let payload = JSONValue.object([
                "streamId": .string(id), "offset": .number(Double(offset)),
                "data": .string(chunk.base64EncodedString()),
            ])
            Task { [weak self, hub] in
                do {
                    let answer = try await hub.client.request(.portWrite, payload: payload)
                    guard let self else { return }
                    self.writing = false
                    self.flushed = max(self.flushed, Int(answer["flushed"]?.numberValue ?? 0))
                    self.pump()
                    self.reader?.drained()
                } catch {
                    self?.fail(error.localizedDescription)
                }
            }
            return
        }
        if wantsShut, !shutSent, opened, !isEnded, queue.isEmpty, sent == flushed {
            shutSent = true
            let payload = JSONValue.object(["streamId": .string(id), "half": .string("write")])
            Task { [hub] in _ = try? await hub.client.request(.portClose, payload: payload) }
        }
    }

    private func fail(_ reason: String, tell: Bool = true) {
        guard !isEnded else { return }
        isEnded = true
        hub.forget(id)
        if tell && opened {
            let payload = JSONValue.object(["streamId": .string(id)])
            Task { [hub] in _ = try? await hub.client.request(.portClose, payload: payload) }
        }
        reader?.ended(reason)
    }
}

/// The streams of one machine link, which hears `port.data` and `port.end` once for all of them. A link that drops
/// ends every stream, since the machine ended them with the channel.
@MainActor final class PortStreamHub {
    let client: any MachineRequesting
    private var streams: [String: PortStream] = [:]
    private var stops: [() -> Void] = []

    init(client: any MachineRequesting) {
        self.client = client
        stops = [
            client.subscribe(.portData) { [weak self] payload in
                guard let id = payload["streamId"]?.stringValue, let stream = self?.streams[id] else { return }
                stream.arrived(
                    offset: Int(payload["offset"]?.numberValue ?? -1), base64: payload["data"]?.stringValue ?? "")
            },
            client.subscribe(.portEnd) { [weak self] payload in
                guard let id = payload["streamId"]?.stringValue, let stream = self?.streams[id] else { return }
                stream.finished(
                    offset: Int(payload["offset"]?.numberValue ?? -1), reason: payload["reason"]?.stringValue ?? "",
                    message: payload["message"]?.stringValue)
            },
            client.observeConnection { [weak self] connected in
                if !connected { self?.abortAll(String(localized: "The connection to the machine dropped.")) }
            },
        ]
    }

    var count: Int { streams.count }

    func open(port: Int, reader: PortStreamReader) async throws -> PortStream {
        let stream = PortStream(hub: self)
        stream.reader = reader
        // Registered first, so data right behind the answer has a stream to go to.
        streams[stream.id] = stream
        do {
            try await stream.start(port: port)
        } catch {
            streams[stream.id] = nil
            throw error
        }
        return stream
    }

    func forget(_ id: String) {
        streams[id] = nil
    }

    func abortAll(_ reason: String) {
        for stream in Array(streams.values) { stream.abort(reason) }
    }

    func dispose() {
        for stop in stops { stop() }
        stops = []
        abortAll(String(localized: "The page closed."))
    }
}
