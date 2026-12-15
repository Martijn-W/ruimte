import Foundation
import Network
import Observation
import RuimtePulsar
import RuimteTransport
import WebKit

/// The dev ports of one project on one machine that a person there shared with this phone, and the browser store that
/// reaches them. The pages of a shared port get a data store of their own, kept in memory for the app's life, so two
/// machines' `localhost:3000` never share cookies, storage or cache, and none of it touches the phone's own pages.
@MainActor @Observable final class PortSite: PortProxyHost {
    /// Whether the machine answers the port streams; an older one keeps refusing every loopback address.
    static func available(on client: any MachineRequesting) -> Bool {
        guard let features = client as? MachineFeatures else { return false }
        return features.answers(.portOpen) && features.answers(.portAsk)
    }

    private static var sites: [String: PortSite] = [:]

    /// The one site of this project on this machine link, made on first use.
    static func of(client: any MachineRequesting, machineID: String, projectID: String) -> PortSite {
        let key = "\(machineID)\n\(projectID)"
        if let site = sites[key], site.client === client { return site }
        sites[key]?.dispose()
        let site = PortSite(client: client, projectID: projectID)
        sites[key] = site
        return site
    }

    let client: any MachineRequesting
    let projectID: String
    /// The shared ports of this project, each with its grant.
    private(set) var grants: [Int: String] = [:]
    /// The ports of this project somebody asked for and nobody answered yet.
    private(set) var asked: Set<Int> = []
    /// What the proxy refused, newest last: another site, or a port nobody shared.
    private(set) var refusals: [String] = []
    private(set) var loaded = false
    @ObservationIgnored private var proxy: PortProxy?
    @ObservationIgnored private var store: WKWebsiteDataStore?
    @ObservationIgnored private var stops: [() -> Void] = []
    @ObservationIgnored private var streamHub: PortStreamHub?

    private init(client: any MachineRequesting, projectID: String) {
        self.client = client
        self.projectID = projectID
        stops = [
            client.subscribe(.portChanged) { [weak self] _ in self?.refresh() },
            // The link comes back after the app was away, and iOS may have taken the listener down meanwhile.
            client.observeConnection { [weak self] connected in
                guard connected, let self else { return }
                self.refresh()
                if let proxy = self.proxy { Task { _ = try? await proxy.listening() } }
            },
        ]
        refresh()
    }

    var hub: PortStreamHub {
        if let streamHub { return streamHub }
        let made = PortStreamHub(client: client)
        streamHub = made
        return made
    }

    func grantID(forPort port: Int) -> String? { grants[port] }

    func refused(_ address: String) {
        refusals = Array((refusals + [address]).suffix(64))
    }

    func refresh() {
        Task { [weak self] in
            guard let self, let answer = try? await self.client.request(.portList, payload: .object([:])) else {
                return
            }
            self.apply(answer)
        }
    }

    func apply(_ answer: JSONValue) {
        var grants: [Int: String] = [:]
        for grant in answer["grants"]?.arrayValue ?? [] where grant["projectId"]?.stringValue == projectID {
            if let port = grant["port"]?.numberValue, let id = grant["id"]?.stringValue { grants[Int(port)] = id }
        }
        var asked: Set<Int> = []
        for ask in answer["asks"]?.arrayValue ?? [] where ask["projectId"]?.stringValue == projectID {
            if let port = ask["port"]?.numberValue { asked.insert(Int(port)) }
        }
        self.grants = grants
        self.asked = asked
        loaded = true
    }

    /// Asks a person on the machine to share the port; the answer comes as `port.changed`.
    func ask(port: Int) async throws {
        let answer = try await client.request(
            .portAsk, payload: .object(["projectId": .string(projectID), "port": .number(Double(port))]))
        if let grant = answer["grant"], let id = grant["id"]?.stringValue {
            grants[port] = id
        } else {
            asked.insert(port)
        }
    }

    /// The data store of this project's shared ports, with every connection sent to the proxy.
    func dataStore() async throws -> WKWebsiteDataStore {
        let proxy = self.proxy ?? PortProxy(host: self)
        self.proxy = proxy
        let port = try await proxy.listening()
        let store = self.store ?? WKWebsiteDataStore.nonPersistent()
        self.store = store
        guard let endpointPort = NWEndpoint.Port(rawValue: port) else { throw URLError(.cannotConnectToHost) }
        var configuration = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: endpointPort))
        configuration.applyCredential(username: proxy.username, password: proxy.password)
        // A proxy that fails is a failed page, never a page loaded around it.
        configuration.allowFailover = false
        store.proxyConfigurations = [configuration]
        return store
    }

    private func dispose() {
        for stop in stops { stop() }
        stops = []
        streamHub?.dispose()
        proxy?.stop()
    }
}
