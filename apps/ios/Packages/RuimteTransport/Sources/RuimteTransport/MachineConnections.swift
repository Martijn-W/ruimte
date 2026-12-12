import Foundation
import Network
import RuimtePulsar

@MainActor public protocol MachineLink: AnyObject {
    func send(_ text: String) throws
    func close()
}

/// How an open link reaches its machine, as a person reads it.
public enum LinkRoute: Equatable, Sendable {
    /// Signaled at the machine's door on the local network.
    case localNetwork
    /// Signaled through the broker, with the data on a direct path.
    case broker
    /// The data goes through a TURN relay.
    case relayed
}

@MainActor public struct LinkEvents {
    public var opened: () -> Void
    public var message: (String) -> Void
    /// A binary frame, which only a `bytes.read` that asked for one gets.
    public var binary: (Data) -> Void
    public var closed: (Error?) -> Void
    public var route: (LinkRoute?) -> Void
    /// The requests the machine names in `endpoint.info`; it comes before `opened`.
    public var features: ([String]) -> Void
    /// The machine accepted this phone's proof, which is before the protocol check that `opened` follows.
    public var accepted: () -> Void
    /// A piece of a frame arrived, the last one included.
    public var progress: () -> Void
    /// Why the attempt is about to close before it opened, when the link knows better than "it failed".
    public var failing: (LinkReconnectReason) -> Void
    public init(
        opened: @escaping () -> Void, message: @escaping (String) -> Void, binary: @escaping (Data) -> Void = { _ in },
        closed: @escaping (Error?) -> Void, route: @escaping (LinkRoute?) -> Void = { _ in },
        features: @escaping ([String]) -> Void = { _ in }, accepted: @escaping () -> Void = {},
        progress: @escaping () -> Void = {}, failing: @escaping (LinkReconnectReason) -> Void = { _ in }
    ) {
        self.opened = opened
        self.message = message
        self.binary = binary
        self.closed = closed
        self.route = route
        self.features = features
        self.accepted = accepted
        self.progress = progress
        self.failing = failing
    }
}

@MainActor public protocol TransportScheduling {
    @discardableResult func after(milliseconds: Double, _ action: @escaping @MainActor () -> Void) -> () -> Void
}

@MainActor public struct TaskTransportScheduler: TransportScheduling {
    nonisolated public init() {}
    public func after(milliseconds: Double, _ action: @escaping @MainActor () -> Void) -> () -> Void {
        let task = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(milliseconds)) } catch { return }
            if !Task.isCancelled { action() }
        }
        return { task.cancel() }
    }
}

@MainActor public final class MachineLease {
    private let sendAction: (String) throws -> Void
    private var releaseAction: (() -> Void)?
    init(send: @escaping (String) throws -> Void, release: @escaping () -> Void) {
        sendAction = send
        releaseAction = release
    }
    public func send(_ text: String) throws {
        guard releaseAction != nil else {
            throw TransportFailure.invalid(String(localized: "This connection to the machine closed.", bundle: .module))
        }
        try sendAction(text)
    }
    public func release() {
        let release = releaseAction
        releaseAction = nil
        release?()
    }
}

@MainActor public final class MachineConnections {
    public typealias Opener = (LinkEvents) throws -> any MachineLink
    private final class Entry {
        let open: Opener
        var members: [UUID: LinkEvents] = [:]
        var link: any MachineLink?
        var generation = 0
        var retry: (() -> Void)?
        var idleCleanup: (() -> Void)?
        /// A drop waits this long for the reconnect to mend it before it is reported.
        var dropReport: (() -> Void)?
        var attempt = 0
        var connected = false
        var route: LinkRoute?
        var features: [String] = []
        var attemptStartedAt: Double = 0
        var failedBecause: LinkReconnectReason?
        init(open: @escaping Opener) { self.open = open }

        /// Lets go of the link, whose late callbacks no longer count, and hands it back.
        @discardableResult func detach() -> (any MachineLink)? {
            generation += 1
            defer { link = nil }
            connected = false
            route = nil
            features = []
            return link
        }

        func each(_ deliver: (LinkEvents) -> Void) {
            for member in Array(members.values) { deliver(member) }
        }
    }
    static let dropGraceMs: Double = 30_000
    private var machines: [String: Entry] = [:]
    private var foregroundScenes = Set<String>()
    private let scheduler: any TransportScheduling
    private let now: @MainActor () -> Double
    private var monitor: NWPathMonitor?
    private var pathFingerprint: String?
    private var lastPath: NWPath?
    private var pathRevision = 0

    /// `now` is in milliseconds since the device started, which a clock change never moves, and only measures how
    /// long an attempt takes.
    public init(
        scheduler: any TransportScheduling = TaskTransportScheduler(), monitorPaths: Bool = true,
        now: @escaping @MainActor () -> Double = { ProcessInfo.processInfo.systemUptime * 1_000 }
    ) {
        self.scheduler = scheduler
        self.now = now
        if monitorPaths {
            let monitor = NWPathMonitor()
            self.monitor = monitor
            monitor.pathUpdateHandler = { [weak self] path in
                Task { @MainActor [weak self] in
                    guard let self, self.lastPath != path else { return }
                    self.lastPath = path
                    self.pathRevision += 1
                    self.pathChanged(fingerprint: String(self.pathRevision), reachable: path.status == .satisfied)
                }
            }
            monitor.start(queue: DispatchQueue(label: "app.ruimte.mobile.network-path"))
        }
    }

    public var machineCount: Int { machines.count }

    public var usesCellular: Bool {
        monitor?.currentPath.usesInterfaceType(.cellular) == true
    }

    public func setScene(_ id: String, foreground: Bool) {
        let wasForeground = !foregroundScenes.isEmpty
        if foreground { foregroundScenes.insert(id) } else { foregroundScenes.remove(id) }
        let isForeground = !foregroundScenes.isEmpty
        guard wasForeground != isForeground else { return }
        for (id, entry) in Array(machines) { restart(id, entry: entry, reopen: isForeground, measured: false) }
    }

    public func pathChanged(fingerprint: String, reachable: Bool) {
        defer { pathFingerprint = fingerprint }
        guard pathFingerprint != fingerprint else { return }
        if pathFingerprint == nil { return }
        // The default route can change while ICE still has a working path to the machine, so an open link is left to
        // its channel's liveness checks.
        for (id, entry) in Array(machines) where !entry.connected {
            restart(id, entry: entry, reopen: reachable && !foregroundScenes.isEmpty)
        }
    }

    public func hold(machineID: String, open: @escaping Opener, events: LinkEvents) -> MachineLease {
        let memberID = UUID()
        let entry = machines[machineID] ?? Entry(open: open)
        machines[machineID] = entry
        entry.idleCleanup?()
        entry.idleCleanup = nil
        entry.members[memberID] = events
        if entry.connected {
            events.features(entry.features)
            events.opened()
            events.route(entry.route)
        } else if entry.link == nil && entry.retry == nil && !foregroundScenes.isEmpty {
            connect(machineID, entry: entry)
        }
        return MachineLease(
            send: { [weak entry] text in
                guard let entry, entry.connected, let link = entry.link else {
                    throw TransportFailure.invalid(String(localized: "The machine is reconnecting.", bundle: .module))
                }
                try link.send(text)
            },
            release: { [weak self, weak entry] in
                guard let self, let entry, self.machines[machineID] === entry else { return }
                entry.members.removeValue(forKey: memberID)
                if entry.members.isEmpty {
                    entry.retry?()
                    entry.retry = nil
                    if self.foregroundScenes.isEmpty {
                        self.suspend(entry)
                        self.machines.removeValue(forKey: machineID)
                    } else {
                        entry.idleCleanup = self.scheduler.after(milliseconds: 30_000) { [weak self, weak entry] in
                            guard let self, let entry, self.machines[machineID] === entry, entry.members.isEmpty else {
                                return
                            }
                            self.suspend(entry)
                            self.machines.removeValue(forKey: machineID)
                        }
                    }
                }
            })
    }

    public func reconnect(machineID: String) {
        guard let entry = machines[machineID] else { return }
        restart(machineID, entry: entry, reopen: !foregroundScenes.isEmpty)
    }

    public func forget(machineID: String) {
        guard let entry = machines.removeValue(forKey: machineID) else { return }
        suspend(entry)
        entry.members.removeAll()
    }

    public func disconnectAll() {
        for entry in machines.values { suspend(entry) }
        machines.removeAll()
    }

    public func shutdown() {
        monitor?.cancel()
        monitor = nil
        disconnectAll()
    }

    /// Drops the entry's link, then the entry once nobody holds it, or opens a new link when `reopen`. A scene that
    /// comes back resumes rather than reconnects, so only a switch of network or an ask names its reason.
    private func restart(_ id: String, entry: Entry, reopen: Bool, measured: Bool = true) {
        suspend(entry)
        if entry.members.isEmpty {
            machines.removeValue(forKey: id)
        } else if reopen {
            if measured { LinkMeasures.record(.reconnecting(.switch)) }
            connect(id, entry: entry)
        }
    }

    private func suspend(_ entry: Entry) {
        entry.retry?()
        entry.retry = nil
        entry.idleCleanup?()
        entry.idleCleanup = nil
        entry.dropReport?()
        entry.dropReport = nil
        let wasConnected = entry.connected
        if let link = entry.detach() {
            LinkProblems.note(.released)
            link.close()
        }
        if wasConnected { entry.each { $0.closed(nil) } }
    }

    private func connect(_ id: String, entry: Entry) {
        entry.generation += 1
        let generation = entry.generation
        LinkProblems.note(.connecting)
        entry.attemptStartedAt = now()
        entry.failedBecause = nil
        let valid = { [weak self, weak entry] () -> Bool in
            guard let self, let entry else { return false }
            return self.machines[id] === entry && entry.generation == generation
        }
        let measureAttempt = { [weak self, weak entry] (outcome: LinkOutcome) in
            guard let self, let entry else { return }
            LinkMeasures.record(
                .connected(
                    path: LinkPath(entry.route), outcome: outcome,
                    milliseconds: max(0, self.now() - entry.attemptStartedAt)))
        }
        let events = LinkEvents(
            opened: { [weak entry] in
                guard valid(), let entry else { return }
                LinkProblems.note(.opened)
                measureAttempt(.ok)
                entry.dropReport?()
                entry.dropReport = nil
                entry.connected = true
                entry.attempt = 0
                entry.each { $0.opened() }
            },
            message: { [weak entry] text in
                guard valid(), let entry else { return }
                entry.each { $0.message(text) }
            },
            binary: { [weak entry] frame in
                guard valid(), let entry else { return }
                entry.each { $0.binary(frame) }
            },
            closed: { [weak self, weak entry] error in
                guard valid(), let self, let entry else { return }
                LinkProblems.note(.closed)
                // A link this pool let go of is no longer valid here, so whatever closes an open one closed on its own.
                // One the reconnect mends within the grace (a machine restarting, a network switch) is no report.
                if entry.connected, entry.dropReport == nil {
                    entry.dropReport = self.scheduler.after(milliseconds: Self.dropGraceMs) { [weak self, weak entry] in
                        guard let self, let entry, self.machines[id] === entry else { return }
                        entry.dropReport = nil
                        if !entry.connected { LinkProblems.report(.dropped) }
                    }
                }
                let wasOpen = entry.connected
                if !wasOpen { measureAttempt(.failed) }
                let reason = wasOpen ? .dropped : entry.failedBecause ?? .failed
                entry.detach()
                entry.each { $0.closed(error) }
                guard !self.foregroundScenes.isEmpty, !entry.members.isEmpty else { return }
                LinkMeasures.record(.reconnecting(reason))
                let delay = min(10_000, 500 * pow(2, Double(min(entry.attempt, 5))))
                entry.attempt += 1
                entry.retry = self.scheduler.after(milliseconds: delay) { [weak self, weak entry] in
                    guard let self, let entry, self.machines[id] === entry else { return }
                    entry.retry = nil
                    self.connect(id, entry: entry)
                }
            },
            route: { [weak entry] route in
                guard valid(), let entry else { return }
                entry.route = route
                entry.each { $0.route(route) }
            },
            features: { [weak entry] features in
                guard valid(), let entry else { return }
                entry.features = features
                entry.each { $0.features(features) }
            },
            progress: { [weak entry] in
                guard valid(), let entry else { return }
                entry.each { $0.progress() }
            },
            failing: { [weak entry] reason in
                guard valid(), let entry else { return }
                entry.failedBecause = reason
            })
        do {
            let opened = try entry.open(events)
            if valid() { entry.link = opened } else { opened.close() }
        } catch { events.closed(error) }
    }
}
