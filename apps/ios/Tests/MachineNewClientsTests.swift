import Foundation
import RuimtePulsar
import XCTest

@testable import Ruimte

/// Holds the iPhone's word about a new client to the desktop's `new-clients.ts`.
@MainActor final class MachineNewClientsTests: XCTestCase {
    private func session(_ id: String, at seconds: Double, _ extra: [String: JSONValue] = [:]) -> MachineClientAccess {
        var object: [String: JSONValue] = [
            "id": .string(id), "label": .string(id), "createdAt": .number(seconds * 1000),
            "lastSeenAt": .number(seconds * 1000),
        ]
        object.merge(extra) { $1 }
        return MachineClientAccess(.object(object))
    }

    func testTheFirstLookOnlyTakesTheWatermark() {
        let found = MachineNewClients.since([session("mac", at: 10)], watermark: nil)
        XCTAssertTrue(found.fresh.isEmpty)
        XCTAssertEqual(found.watermark, Date(timeIntervalSince1970: 10))
    }

    func testAClientNewerThanTheWatermarkIsNamedButNeverThisPhoneOrAMachine() {
        let found = MachineNewClients.since(
            [
                session("old", at: 5), session("later", at: 30), session("new", at: 20),
                session("phone", at: 40, ["current": .bool(true)]),
                session("peer", at: 50, ["machineId": .string("studio")]),
            ], watermark: Date(timeIntervalSince1970: 10))
        XCTAssertEqual(found.fresh.map(\.id), ["new", "later"])
        XCTAssertEqual(found.watermark, Date(timeIntervalSince1970: 30))
    }

    func testTheWatermarkIsKeptPerMachine() {
        XCTAssertEqual(MachineNewClients.key(machineID: "studio"), "ruimte.ios.knownClients.studio")
    }
}
