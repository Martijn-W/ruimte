#if os(iOS) && canImport(WebRTC)
import Foundation
import RuimtePulsar
@preconcurrency import WebRTC

@MainActor public final class NativeWebRTCLink: NSObject, MachineLink {
    private static let factory = RTCPeerConnectionFactory()
    private let machineID: String
    private let machineKey: String
    private let signer: any SessionSigner
    private let lanFailed: () -> Void
    private let ownIce: [JSONValue]
    private let relayOnly: Bool
    private let access: (() async throws -> JSONValue)?
    private let events: LinkEvents
    private let connectionID: String
    private let startedAt = ProcessInfo.processInfo.systemUptime
    private let scheduler: any TransportScheduling
    private var signaling: SignalingRace?
    private var signalingRoute: SignalingRoute?
    private var peer: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var incoming: DirectFrameInbox?
    private var deflating = false
    private var liveness: ChannelLiveness?
    private var gate: ProtocolGate?
    private var receivedBytes: Double?
    private var reportedRoute: LinkRoute?
    private var sampling = false
    private var authenticated = false
    private var proofSent = false
    private var ended = false
    private var negotiationStarted = false
    private var offerSDP: String?
    private var binding: String?
    private var cancelTimeout: (() -> Void)?
    private var cancelGather: (() -> Void)?
    private var cancelInitialGather: (() -> Void)?
    private var initialGatherElapsed = false
    private var cancelTick: (() -> Void)?
    private var gatherDone: (() -> Void)?
    private var candidates = PendingIceCandidates()
    private var offerTask: Task<Void, Never>?
    private var answerTask: Task<Void, Never>?
    private var accessTask: Task<Void, Never>?

    /// `lanFailed` runs when an attempt that signaled at the machine's door ends before its channel opened.
    public init(
        signaling: MachineSignaling, iceServers: [JSONValue], relayOnly: Bool = false, onCellular: Bool = false,
        access: (() async throws -> JSONValue)? = nil,
        scheduler: any TransportScheduling = TaskTransportScheduler(),
        events: LinkEvents, lanFailed: @escaping () -> Void = {}
    ) throws {
        machineID = signaling.machineID
        machineKey = signaling.machineKey
        signer = signaling.signer
        self.lanFailed = lanFailed
        self.ownIce = iceServers
        self.relayOnly = relayOnly
        self.access = access
        self.events = events
        self.scheduler = scheduler
        connectionID = try Base64URL.randomToken(bytes: 16)
        super.init()
        incoming = DirectFrameInbox(
            policy: { [weak self] in
                guard let self, !ended else { return nil }
                if authenticated { events.progress() }
                return DirectReceivePolicy(authenticated: authenticated, deflating: deflating)
            },
            received: { [weak self] in self?.receive($0) })
        cancelTimeout = scheduler.after(milliseconds: 20_000) { [weak self] in
            self?.events.failing(.timeout)
            self?.fail(
                String(localized: "The direct connection did not come up within 20 seconds.", bundle: .module))
        }
        let race: SignalingRace
        do {
            race = try signaling.race(
                connectionID: connectionID, scheduler: scheduler,
                events: .init(
                    ready: { [weak self] route, servers in self?.negotiate(route: route, servers) },
                    signal: { [weak self] envelope in self?.receiveSignal(envelope) },
                    failed: { [weak self] error in self?.end(error) }))
        } catch {
            cancelTimeout?()
            throw error
        }
        self.signaling = race
        race.start(onCellular: onCellular)
    }

    public func send(_ text: String) throws {
        guard authenticated, !ended else {
            throw TransportFailure.invalid(
                String(localized: "This device is not signed in to the machine.", bundle: .module))
        }
        do { try sendFrame(text) } catch {
            end(error)
            throw error
        }
    }

    public func close() { end(nil) }

    private func trace(_ message: String) {
        #if DEBUG
        guard ProcessInfo.processInfo.environment["RUIMTE_TRACE_CONNECTION"] == "1" else { return }
        let elapsed = Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1_000)
        print("[connection \(connectionID.prefix(8)) +\(elapsed)ms] \(message)")
        #endif
    }

    private func negotiate(route: SignalingRoute, _ servers: [JSONValue]) {
        guard !ended, !negotiationStarted else { return }
        negotiationStarted = true
        signalingRoute = route
        trace("\(route == .localNetwork ? "door" : "broker") ready, \(servers.count) ICE servers")
        do {
            let configuration = RTCConfiguration()
            configuration.sdpSemantics = .unifiedPlan
            configuration.iceTransportPolicy = relayOnly ? .relay : .all
            configuration.iceServers = try IceServers.merge(own: ownIce, route: servers).map { server in
                let urls = server["urls"]!.arrayValue!.compactMap(\.stringValue)
                return RTCIceServer(
                    urlStrings: urls, username: server["username"]?.stringValue ?? "",
                    credential: server["credential"]?.stringValue ?? "")
            }
            let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
            guard
                let created = Self.factory.peerConnection(
                    with: configuration, constraints: constraints, delegate: self)
            else {
                throw TransportFailure.invalid(TransportWords.setupFailed)
            }
            peer = created
            let channelConfiguration = RTCDataChannelConfiguration()
            channelConfiguration.isOrdered = true
            guard
                let channel = created.dataChannel(
                    forLabel: WireConstants.directChannelLabel, configuration: channelConfiguration)
            else {
                throw TransportFailure.invalid(TransportWords.setupFailed)
            }
            self.channel = channel
            channel.delegate = self
            offerTask = Task { [weak self] in
                guard let self, !self.ended else { return }
                do {
                    let description = try await created.offer(for: constraints)
                    guard !self.ended, !Task.isCancelled else { return }
                    try await created.setLocalDescription(description)
                    guard !self.ended, !Task.isCancelled else { return }
                    self.waitForGathering()
                } catch {
                    if !Task.isCancelled { self.end(error) }
                }
            }
        } catch { end(error) }
    }

    private func waitForGathering() {
        guard let peer else { return }
        if peer.iceGatheringState == .complete {
            offer()
            return
        }
        gatherDone = { [weak self] in self?.offer() }
        // Include initial routes for deployed daemons; slow interfaces and TURN can trickle after the answer.
        cancelInitialGather = scheduler.after(milliseconds: 250) { [weak self] in
            guard let self else { return }
            self.initialGatherElapsed = true
            self.offerIfReady()
        }
        cancelGather = scheduler.after(milliseconds: 5_000) { [weak self] in self?.finishGathering() }
    }

    private func offerIfReady() {
        guard initialGatherElapsed, gatherDone != nil,
            let sdp = peer?.localDescription?.sdp,
            PendingIceCandidates.hasInitialRoute(sdp, relayOnly: relayOnly)
        else { return }
        finishGathering()
    }

    private func finishGathering() {
        cancelInitialGather?()
        cancelInitialGather = nil
        cancelGather?()
        cancelGather = nil
        let finish = gatherDone
        gatherDone = nil
        finish?()
    }

    private func offer() {
        guard !ended, offerSDP == nil, let sdp = peer?.localDescription?.sdp else { return }
        offerSDP = sdp
        candidates.offered(sdp)
        trace("offer with \(sdp.components(separatedBy: "a=candidate:").count - 1) candidates")
        accessTask = Task { [weak self] in
            guard let self else { return }
            do {
                var signal: [String: JSONValue] = ["kind": .string("offer"), "sdp": .string(sdp)]
                if let access { signal["access"] = try await access() }
                guard !ended, !Task.isCancelled else { return }
                let envelope = try WireSchema.validate(
                    "SignalEnvelopeSchema",
                    .object(["connectionId": .string(connectionID), "signal": .object(signal)]))
                try signaling?.send(envelope)
                trace("offer sent")
            } catch { if !Task.isCancelled { end(error) } }
        }
    }

    /// A signal the machine signed for this attempt, whichever way it came.
    private func receiveSignal(_ envelope: JSONValue) {
        guard !ended else { return }
        do {
            let signal = try field(envelope, "signal")
            switch try string(signal, "kind") {
            case "answer":
                trace("answer received")
                guard let peer, let offerSDP, binding == nil else { return }
                let sdp = try string(signal, "sdp")
                binding = try DirectIdentity.channelBinding(offer: offerSDP, answer: sdp)
                answerTask = Task { [weak self] in
                    guard let self, !self.ended else { return }
                    do {
                        try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
                        guard !self.ended, !Task.isCancelled else { return }
                        self.trace("answer applied")
                        let pending = self.candidates.answerApplied()
                        self.trace("forwarding \(pending.local.count) additional candidates")
                        for candidate in pending.remote { try self.addCandidate(candidate) }
                        for candidate in pending.local { self.relayCandidate(candidate) }
                    } catch {
                        if !Task.isCancelled { self.end(error) }
                    }
                }
            case "candidate":
                if let ready = candidates.received(signal) { try addCandidate(ready) }
            case "close":
                let reason = try string(signal, "reason")
                throw TransportFailure.refused(
                    code: MachineErrorCode(rawValue: reason),
                    reason: String(localized: "The machine ended this connection: \(reason).", bundle: .module))
            default: break
            }
        } catch { end(error) }
    }

    private func addCandidate(_ signal: JSONValue) throws {
        let candidate = try string(signal, "candidate")
        guard !candidate.isEmpty else { return }
        let ice = RTCIceCandidate(
            sdp: candidate, sdpMLineIndex: Int32(signal["sdpMLineIndex"]?.numberValue ?? 0),
            sdpMid: signal["sdpMid"]?.stringValue)
        peer?.add(ice) { _ in }
    }

    private func relayCandidate(_ signal: JSONValue) {
        guard !ended, !authenticated else { return }
        do {
            let envelope = try WireSchema.validate(
                "SignalEnvelopeSchema",
                .object([
                    "connectionId": .string(connectionID), "signal": signal,
                ]))
            try signaling?.send(envelope)
        } catch { end(error) }
    }

    private func generatedCandidate(_ candidate: RTCIceCandidate) {
        guard !ended, !authenticated else { return }
        let kind =
            candidate.sdp.components(separatedBy: " typ ").last?.components(separatedBy: " ").first ?? "unknown"
        trace("local candidate \(kind)")
        let signal: JSONValue = .object([
            "kind": .string("candidate"), "candidate": .string(candidate.sdp),
            "sdpMid": candidate.sdpMid.map(JSONValue.string) ?? .null,
            "sdpMLineIndex": .number(Double(candidate.sdpMLineIndex)),
        ])
        if let ready = candidates.generated(signal) { relayCandidate(ready) }
        offerIfReady()
    }

    private func receive(_ data: Data, isBinary: Bool) {
        guard !ended else { return }
        liveness?.heard(now: now)
        incoming?.push(data, isBinary: isBinary)
    }

    private func receive(_ result: DirectFrameResult) {
        guard !ended else { return }
        switch result {
        case .partial: break
        case .failure(let failure):
            switch failure {
            case .tooLarge: fail(TransportWords.tooLarge)
            case .unreadable: fail(TransportWords.unreadableReply)
            case .unexpectedBinary:
                fail(
                    String(
                        localized: "The machine gave an unexpected answer to the direct connection.",
                        bundle: .module))
            }
        case .binary(let frame): events.binary(frame)
        case .text(let frame, let units, let deflated):
            if units > 1_024 * 1_024 {
                trace("received large \(deflated ? "deflated " : "")frame: \(units) UTF-16 units")
            }
            if authenticated {
                gate?.receive(frame)
                return
            }
            do { try handshake(JSONValue.decode(Data(frame.utf8))) } catch { end(error) }
        }
    }

    private func handshake(_ frame: JSONValue) throws {
        trace("handshake frame")
        if !proofSent {
            guard let binding else { throw TransportFailure.invalid(TransportWords.setupFailed) }
            let proof = try DirectIdentity.proof(
                challenge: frame, binding: binding, machineID: machineID, machineKey: machineKey, signer: signer)
            proofSent = true
            deflating = proof["compression"] != nil
            try sendFrame(wireText(proof))
            return
        }
        let verdict = try WireSchema.validate("DirectVerdictFrameSchema", frame)
        guard verdict["type"]?.stringValue == "direct.accepted" else {
            throw DirectIdentity.refusal(verdict)
        }
        authenticated = true
        trace("authenticated")
        events.accepted()
        signaling?.close()
        signaling = nil
        liveness = ChannelLiveness(now: now)
        scheduleTick()
        let gate = ProtocolGate(
            send: { [weak self] in try self?.sendFrame($0) },
            open: { [weak self] features in
                guard let self, !ended else { return }
                cancelTimeout?()
                cancelTimeout = nil
                events.features(features)
                // The route goes first, so the attempt's measurement knows the path it opened on, a relay the
                // statistics already found included.
                report(reportedRoute ?? directRoute)
                events.opened()
            },
            message: { [weak self] in self?.events.message($0) },
            refuse: { [weak self] in
                self?.events.failing(.refused)
                self?.end($0)
            })
        self.gate = gate
        gate.start()
    }

    private func report(_ route: LinkRoute) {
        guard reportedRoute != route else { return }
        reportedRoute = route
        events.route(route)
    }

    private var now: Double { ProcessInfo.processInfo.systemUptime * 1_000 }

    private func scheduleTick() {
        cancelTick = scheduler.after(milliseconds: WireConstants.directPingTickMs) { [weak self] in
            guard let self, !self.ended else { return }
            self.tick()
            if !self.ended { self.scheduleTick() }
        }
    }

    private func tick() {
        guard !sampling, let peer else {
            checkLiveness()
            return
        }
        sampling = true
        peer.statistics { [weak self] statistics in
            Task { @MainActor in
                guard let self else { return }
                self.sampling = false
                guard !self.ended else { return }
                self.observe(statistics)
                self.checkLiveness()
            }
        }
    }

    /// Takes the bytes received, which liveness counts as hearing the machine, and the route of the selected pair.
    private func observe(_ statistics: RTCStatisticsReport) {
        let stats = Array(statistics.statistics.values)
        let transports = stats.filter { $0.type == "transport" }
        let totals = transports.compactMap { ($0.values["bytesReceived"] as? NSNumber)?.doubleValue }
        if !totals.isEmpty { receivedBytes = totals.reduce(0, +) }
        let selectedID = transports.compactMap { $0.values["selectedCandidatePairId"] as? String }.first
        let pairs = stats.filter { $0.type == "candidate-pair" }
        guard
            let selected = selectedID.flatMap({ statistics.statistics[$0] })
                ?? pairs.first(where: { ($0.values["selected"] as? Bool) == true })
                ?? pairs.first(where: {
                    ($0.values["nominated"] as? Bool) == true && ($0.values["state"] as? String) == "succeeded"
                })
        else { return }
        let candidateType = { (key: String) in
            (selected.values[key] as? String).flatMap {
                statistics.statistics[$0]?.values["candidateType"] as? String
            }
        }
        let localType = candidateType("localCandidateId")
        let remoteType = candidateType("remoteCandidateId")
        let route = localType == "relay" || remoteType == "relay" ? .relayed : directRoute
        guard reportedRoute != route else { return }
        let rtt = (selected.values["currentRoundTripTime"] as? NSNumber).map { Int($0.doubleValue * 1_000) }
        trace(
            "route \(localType ?? "unknown")/\(remoteType ?? "unknown"), RTT \(rtt.map(String.init) ?? "unknown")ms"
        )
        report(route)
    }

    private var directRoute: LinkRoute { signalingRoute == .localNetwork ? .localNetwork : .broker }

    private func checkLiveness() {
        guard !ended else { return }
        switch liveness?.tick(now: now, received: receivedBytes) {
        case .ping(let id):
            do {
                let request = try WireSchema.validate(
                    "RequestSchema",
                    .object(["id": .string(id), "type": .string(WireRequest.serverPing.rawValue), "payload": .object([:])]))
                try sendFrame(wireText(request))
            } catch { end(error) }
        case .dead:
            fail(String(localized: "The machine stopped answering over the direct connection.", bundle: .module))
        default: break
        }
    }

    private func sendFrame(_ frame: String) throws {
        guard let channel, channel.readyState == .open else {
            throw TransportFailure.invalid(String(localized: "The direct connection is not open.", bundle: .module))
        }
        for piece in DirectFraming.split(frame) {
            guard channel.sendData(RTCDataBuffer(data: Data(piece.utf8), isBinary: false)) else {
                throw TransportFailure.invalid(
                    String(localized: "The direct connection refused data.", bundle: .module))
            }
        }
    }

    private func fail(_ reason: String) {
        end(TransportFailure.invalid(reason))
    }

    private func end(_ error: Error?) {
        guard !ended else { return }
        ended = true
        incoming?.close()
        trace("ended: \(error?.localizedDescription ?? "closed")")
        cancelTimeout?()
        cancelGather?()
        cancelTick?()
        cancelInitialGather?()
        gatherDone = nil
        offerTask?.cancel()
        offerTask = nil
        answerTask?.cancel()
        answerTask = nil
        accessTask?.cancel()
        accessTask = nil
        signaling?.close()
        signaling = nil
        if error != nil, !authenticated, signalingRoute == .localNetwork { lanFailed() }
        let closingPeer = peer
        let closingChannel = channel
        peer = nil
        channel = nil
        closingChannel?.delegate = nil
        closingPeer?.delegate = nil
        if closingChannel?.readyState == .open {
            // SCTP stream reset must reach the machine before tearing down DTLS.
            closingChannel?.close()
            scheduler.after(milliseconds: 2_000) {
                if closingPeer != nil { LinkProblems.note(.closingPeer) }
                closingPeer?.close()
            }
        } else {
            closingChannel?.close()
            if closingPeer != nil { LinkProblems.note(.closingPeer) }
            closingPeer?.close()
        }
        events.closed(error)
    }
}

extension NativeWebRTCLink: RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    nonisolated public func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        Task { @MainActor [weak self] in
            if dataChannel.readyState == .closed {
                self?.fail(String(localized: "The direct connection closed.", bundle: .module))
            }
        }
    }
    nonisolated public func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let data = buffer.data
        let isBinary = buffer.isBinary
        Task { @MainActor [weak self] in self?.receive(data, isBinary: isBinary) }
    }
    nonisolated public func peerConnection(
        _ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState
    ) {}
    nonisolated public func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated public func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated public func peerConnection(
        _ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState
    ) {
        Task { @MainActor [weak self] in
            self?.trace("ICE state \(newState.rawValue)")
            if newState == .failed {
                self?.fail(String(localized: "No network path to the machine.", bundle: .module))
            }
        }
    }
    nonisolated public func peerConnection(
        _ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState
    ) {
        Task { @MainActor [weak self] in
            if newState == .complete { self?.finishGathering() }
        }
    }
    nonisolated public func peerConnection(
        _ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate
    ) {
        Task { @MainActor [weak self] in self?.generatedCandidate(candidate) }
    }
    nonisolated public func peerConnection(
        _ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]
    ) {}
    nonisolated public func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}
#endif
