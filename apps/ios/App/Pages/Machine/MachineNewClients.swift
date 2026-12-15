import Foundation
import Observation
import RuimtePulsar
import RuimteTransport
import SwiftUI

/// The clients of the account that came in on a machine since this phone last looked, as the desktop tells of them:
/// read on every link and on every change of who is connected.
@MainActor @Observable
final class MachineNewClients {
    private(set) var fresh: [MachineClientAccess] = []
    @ObservationIgnored private let client: any MachineRequesting
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let key: String
    @ObservationIgnored private lazy var live = LiveResource(
        client: client, events: [.reread(.clientChanged)], watch: .area(.clientWatch, gated: true),
        read: { [weak self] in await self?.load() })

    init(client: any MachineRequesting, machineID: String, defaults: UserDefaults = .standard) {
        self.client = client
        self.defaults = defaults
        key = Self.key(machineID: machineID)
    }

    static func key(machineID: String) -> String { "ruimte.ios.knownClients.\(machineID)" }

    func start() { live.start() }

    func stop() { live.stop() }

    func dismiss() { fresh = [] }

    /// Never this phone and never another machine working here. The first look only takes the watermark, so a phone new
    /// to a machine names nobody.
    static func since(_ clients: [MachineClientAccess], watermark: Date?) -> (
        fresh: [MachineClientAccess], watermark: Date
    ) {
        let others = clients.filter { !$0.current && $0.machineID == nil }
        let newest = others.map(\.createdAt).reduce(watermark ?? .distantPast, max)
        guard let watermark else { return ([], newest) }
        let fresh = others.filter { $0.createdAt > watermark }.sorted { $0.createdAt < $1.createdAt }
        return (fresh, newest)
    }

    private func load() async {
        guard let result = try? await client.request(.authSessions) else { return }
        let stored = defaults.object(forKey: key) as? Double
        let found = Self.since(
            result.list("sessions").map(MachineClientAccess.init),
            watermark: stored.map { Date(timeIntervalSince1970: $0) })
        defaults.set(found.watermark.timeIntervalSince1970, forKey: key)
        let shown = Set(fresh.map(\.id))
        fresh += found.fresh.filter { !shown.contains($0.id) }
    }
}

/// One client of the account new on this machine, with the way to Access where a person revokes one that is not theirs.
struct MachineNewClientBanner: View {
    let client: MachineClientAccess
    let machine: String
    let open: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(lucide: client.icon, size: 16)
                    .foregroundStyle(MobileStyle.statusRunning)
                    .centeredOnFirstLine(of: .subheadline)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(client.label) connected to \(machine)", comment: "%1$@ is a device, %2$@ a machine")
                        .font(.subheadline)
                    Text("A new device on your account. Not yours? Revoke it under Access.")
                        .font(.caption).foregroundStyle(MobileStyle.muted)
                }
            }
            Spacer(minLength: 8)
            Button("Open Access", action: open).buttonStyle(.mobileCapsuleSmallProminent)
        }
        .padding(.vertical, 2)
    }
}
