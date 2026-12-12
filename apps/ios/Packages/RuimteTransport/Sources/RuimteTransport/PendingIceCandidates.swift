import Foundation
import RuimtePulsar

struct PendingIceCandidates {
    private var local: [JSONValue] = []
    private var remote: [JSONValue] = []
    private var answered = false
    private var sent = Set<String>()

    static func hasInitialRoute(_ sdp: String, relayOnly: Bool) -> Bool {
        candidateLines(sdp).contains { line in
            let fields = line.split(whereSeparator: { $0.isWhitespace })
            return fields.count >= 8 && fields[6] == "typ" && (!relayOnly || fields[7] == "relay")
        }
    }

    mutating func offered(_ sdp: String) {
        // Replaying routes already in the SDP can exhaust the broker limit before ICE connects.
        let included = Set(Self.candidateLines(sdp).map { Self.identity(String($0.dropFirst(2))) })
        sent.formUnion(included)
        local.removeAll { included.contains(Self.identity($0["candidate"]?.stringValue ?? "")) }
    }

    mutating func generated(_ candidate: JSONValue) -> JSONValue? {
        if let value = candidate["candidate"]?.stringValue, !sent.insert(Self.identity(value)).inserted { return nil }
        if answered { return candidate }
        local.append(candidate)
        return nil
    }

    mutating func received(_ candidate: JSONValue) -> JSONValue? {
        // A route may arrive while libwebrtc is still applying the machine's answer.
        if answered { return candidate }
        remote.append(candidate)
        return nil
    }

    mutating func answerApplied() -> (local: [JSONValue], remote: [JSONValue]) {
        // The daemon may still be authorizing the offer before it replies. Earlier candidates can be dropped.
        answered = true
        defer {
            local.removeAll()
            remote.removeAll()
        }
        return (local, remote)
    }

    private static func candidateLines(_ sdp: String) -> [String] {
        sdp.components(separatedBy: .newlines).filter { $0.hasPrefix("a=candidate:") }
    }

    private static func identity(_ candidate: String) -> String {
        // SDP and delegate candidates can differ in optional generation, ufrag and network-cost extensions.
        let fields = candidate.split(whereSeparator: { $0.isWhitespace })
        var key = fields.prefix(8).joined(separator: " ")
        if let index = fields.firstIndex(of: "tcptype"), fields.indices.contains(index + 1) {
            key += " tcptype " + fields[index + 1]
        }
        return key
    }
}
