import Foundation
import Network
import Observation
import RuimtePulsar
import RuimteTransport
import WebKit

/// The local servers of one machine as a project there opens them on this phone, and the browser store that reaches
/// them. The pages of a local server get a data store of their own per project, kept in memory for the app's life, so
/// two machines' `localhost:3000` never share cookies, storage or cache, and none of it touches the phone's own pages.
@MainActor @Observable final class PortSite: PortProxyHost {
    /// Whether the machine answers the port streams; an older one keeps refusing every loopback address.
    static func available(on client: any MachineRequesting) -> Bool {
        guard let features = client as? MachineFeatures else { return false }
        return features.answers(.portOpen)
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
    /// The machine's switch that lets a person's devices open its local servers. A machine that answers the streams
    /// starts with it on, so it reads as on until the machine says otherwise.
    private(set) var opensLocalServers = true
    /// What the proxy refused, newest last: another site, or a port while the switch is off.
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
            client.subscribe(.endpointChanged) { [weak self] value in self?.apply(value) },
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

    func refused(_ address: String) {
        refusals = Array((refusals + [address]).suffix(64))
    }

    func refresh() {
        Task { [weak self] in
            guard let self, let answer = try? await self.client.request(.endpointInfo, payload: .object([:])) else {
                return
            }
            self.apply(answer)
        }
    }

    /// Takes the switch from `endpoint.info` or `endpoint.changed`; a message without it leaves it as it stands.
    func apply(_ settings: JSONValue) {
        if let on = settings["devicesOpenLocalServers"]?.boolValue { opensLocalServers = on }
        loaded = true
    }

    /// The data store of this project's local server pages, with every connection sent to the proxy.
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
