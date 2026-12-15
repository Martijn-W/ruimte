import RuimtePulsar
import RuimteShared
import RuimteTransport
import SwiftUI

/// A machine: how it is reached and on which version, the update of its app, its projects, files, devices, processes
/// and usage, and what belongs to the machine itself, such as keep awake. Every row stands from the first frame of the
/// push, so the page never swaps what it shows once the machine answers.
struct MachinePage: View {
    @Bindable var session: SharedMachineSession
    let runtime: AppRuntime
    var settingsLink: SettingsLink?
    @State private var lease: MachineNavigationLease?
    @State private var filesTrail = FilesTrail()
    @State private var projects: MachineProjectList
    @State private var devices: MachineDevices
    @State private var destination: Destination?
    @State private var openingFolder = false
    @State private var naming = false
    @State private var access = false
    @State private var diagnostics = false
    @State private var removing = false
    @State private var removal: String?
    @State private var confirming: MachineWork?
    @Environment(\.dismiss) private var dismiss
    @State private var agents: MachineAgentsModel
    @State private var newClients: MachineNewClients

    private enum Destination: Hashable {
        case projects, files, devices, processes, usage, storage, agents
        case account(kind: String, id: String)
    }

    init(session: SharedMachineSession, runtime: AppRuntime, settingsLink: SettingsLink? = nil) {
        self.session = session
        self.runtime = runtime
        self.settingsLink = settingsLink
        _projects = State(initialValue: MachineProjectList(session: session))
        _agents = State(initialValue: MachineAgentsModel(client: session.rpc))
        _newClients = State(initialValue: MachineNewClients(client: session.rpc, machineID: session.machine.id))
        let endpoint = session.endpoint
        _devices = State(
            initialValue: MachineDevices(client: session.rpc) { endpoint.info?.platform })
    }

    private var endpoint: MachineEndpoint { session.endpoint }
    /// Output is newer than the oldest machine the app talks to.
    private var keepsOutput: Bool {
        session.connected && (session.rpc as? MachineFeatures)?.answers(.artifactStorage) == true
    }
    private var name: String { endpoint.label ?? session.machine.name }

    var body: some View {
        MobileList {
            header.listRowInsets(NowSections.cardInsets)
            if let update = endpoint.update, update.headline != nil || endpoint.install == .started {
                MachineUpdateBanner(update: update, install: endpoint.install) {
                    Task { await endpoint.askToInstall() }
                }
                .modifier(MachinePageRow())
                .listRowInsets(NowSections.cardInsets)
            }
            ForEach(newClients.fresh) { client in
                MachineNewClientBanner(client: client, machine: name) {
                    newClients.dismiss()
                    access = true
                }
                .modifier(MachinePageRow())
                .listRowInsets(NowSections.cardInsets)
            }
            if let problem = endpoint.problem ?? session.problem {
                MachineProblemRow(problem: problem, reconnect: session.connected ? nil : { session.reconnect() })
                    .listRowInsets(NowSections.cardInsets)
            }
            pills
            let accounts = session.connected ? MachineLimits.card(session.usageWidget).lines : []
            if !accounts.isEmpty {
                MobileSectionHeader(title: String(localized: "Accounts")).padding(.top, MobileSpacing.large)
                MobileRowGroup(items: accounts) { line in
                    Button {
                        destination = .account(kind: line.kind, id: line.accountID)
                    } label: {
                        PageRow(title: line.name, subtitle: line.subtitle, muted: line.signedOut) {
                            ProviderMark(provider: line.kind, accountColor: line.color, size: 20)
                        } trailing: {
                            PageChevron()
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            MobileSectionHeader(title: String(localized: "On this machine")).padding(.top, MobileSpacing.large)
            MobileRowGroup(items: settingRows, glyphs: false) { setting in
                settingRow(setting)
            }
        }
        .navigationTitle(name)
        .modifier(PhoneSubtitle(text: MobileDevice.isPad ? nil : endpoint.version.map { "Ruimte \($0)" }))
        .navigationBarTitleDisplayMode(MobileDevice.isPad ? .automatic : .inline)
        .navigationDestination(item: $destination) { destination in
            switch destination {
            case .projects: MachineProjectsPage(session: session, list: projects)
            case .files: MachineFilesPage(client: session.rpc, path: "~").environment(\.filesTrail, filesTrail)
            case .devices: MachineDevicesPage(session: session, devices: devices, projects: projects)
            case .processes: ProcessesPage(client: session.rpc, machineName: name)
            case .usage: MachineUsagePage(client: session.rpc, machineName: name, machines: usageMachines)
            case .storage: MachineStoragePage(session: session, machineName: name, projects: projects.listed)
            case .agents: MachineAgentsPage(session: session)
            case .account(let kind, let id):
                MachineAccountPage(session: session, model: agents, kind: kind, accountID: id)
            }
        }
        // An iPhone's bar keeps room for the name: Open folder goes in the menu, and settings stay on the tabs' pages.
        .toolbar {
            if MobileDevice.isPad {
                ToolbarItem(id: "machine.openFolder", placement: .topBarTrailing) {
                    Button(String(localized: "Open folder"), lucideIcon: "folder-open") { openingFolder = true }
                        .disabled(!session.connected)
                }
            }
            ToolbarItem(id: "machine.menu", placement: .topBarTrailing) {
                Menu {
                    Group {
                        if MobileDevice.isPad {
                            Button(String(localized: "Machine settings"), lucideIcon: "pencil") { naming = true }
                        } else {
                            Button(String(localized: "Name and icon"), lucideIcon: "square-pen") { naming = true }
                            Button(String(localized: "Access"), lucideIcon: "key-round") { access = true }
                            Button(String(localized: "Open folder as project…"), lucideIcon: "folder-open") {
                                openingFolder = true
                            }
                        }
                    }
                    .disabled(!session.connected)
                    Divider()
                    Button(String(localized: "Reconnect"), lucideIcon: "refresh-cw") { session.reconnect() }
                    Button(String(localized: "Connection diagnostics"), lucideIcon: "stethoscope") {
                        diagnostics = true
                    }
                    if runtime.account != nil {
                        Divider()
                        Button(String(localized: "Remove from account…"), lucideIcon: "unlink", role: .destructive) {
                            removing = true
                        }
                    }
                } label: {
                    Image(lucide: "ellipsis").accessibilityLabel("Machine")
                }
            }
            if MobileDevice.isPad, let settingsLink {
                SettingsToolbarItem(link: settingsLink)
            }
        }
        .task {
            if lease == nil { lease = MachineNavigationLease(session) }
            projects.follow()
        }
        .task(id: session.generation) {
            guard session.connected else { return }
            if endpoint.streamingAllowed { await devices.load() }
        }
        .task(id: session.connected) {
            if session.connected { await endpoint.followLatency() }
        }
        .onDisappear { projects.unfollow() }
        .refreshable {
            await endpoint.refresh()
            await projects.load()
        }
        .onChange(of: endpoint.install) { _, step in
            if case .confirming(let work) = step { confirming = work }
        }
        .alert(
            "Restart Ruimte on \(name)?",
            isPresented: $confirming.isPresent(),
            presenting: confirming
        ) { _ in
            Button("Restart", role: .destructive) { Task { await endpoint.confirmInstall() } }
            Button("Cancel", role: .cancel) { endpoint.cancelInstall() }
        } message: { work in
            Text(EndpointUpdate.restartQuestion(update: endpoint.update, work: work, machine: name))
        }
        .mobileSheet(isPresented: $openingFolder) { OpenFolderSheet(session: session) }
        .mobileSheet(isPresented: $naming) {
            MachineIdentitySheet(
                endpoint: endpoint, fallbackName: name,
                access: MobileDevice.isPad ? (session: session, runtime: runtime) : nil)
        }
        .mobileSheet(isPresented: $access) { MachineAccessSheet(session: session, runtime: runtime, name: name) }
        .mobileSheet(isPresented: $diagnostics) { ConnectionScreen(runtime: runtime) }
        .alert("Remove \(name) from your account?", isPresented: $removing) {
            Button("Remove", role: .destructive) { Task { await remove() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(
                "Your devices lose it. The machine keeps running with its projects, and signing in there adds it again."
            )
        }
        .alert(
            "Could not remove \(name)", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } })
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(verbatim: removal ?? "")
        }
        .onAppear {
            AppUsage.screen(.screenMachine)
            newClients.start()
        }
        .onDisappear { newClients.stop() }
    }

    private func remove() async {
        do {
            try await runtime.removeFromAccount(session.machine.id)
            dismiss()
        } catch {
            removal = error.localizedDescription
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: MobileSpacing.medium) {
            MobileStatusGlyph(tone: .idle, symbol: session.icons.icon?.value ?? "server")
                .centeredOnFirstLine(of: .caption1)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                MobileStatus(title: reach, color: session.connected ? MobileStyle.positive : MobileStyle.faint)
                // On an iPhone the version stands under the page's title.
                if MobileDevice.isPad, let version = endpoint.version {
                    Text("Ruimte \(version)").font(.caption).foregroundStyle(MobileStyle.muted)
                }
            }
        }
        .modifier(MachinePageRow())
    }

    /// The machine's tools: pills under the title on an iPhone, as a project's are, and rows beside the iPad's list.
    @ViewBuilder private var pills: some View {
        if MobileDevice.isPad {
            MobileRowGroup(items: MachineLink.allCases) { link in
                linkRow(link)
            }
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: MobileSpacing.small) {
                    pill(
                        String(localized: "Projects"), icon: "folders",
                        count: projects.listed.isEmpty ? nil : projects.listed.count
                    ) { destination = .projects }
                    pill(String(localized: "Files"), icon: "folder") { destination = .files }
                        .disabled(!session.connected)
                    pill(String(localized: "Devices"), icon: "tablet-smartphone", count: devices.runningCount) {
                        destination = .devices
                    }
                    pill(String(localized: "Processes"), icon: "activity") { destination = .processes }
                    pill(String(localized: "Usage"), icon: "chart-no-axes-column") { destination = .usage }
                    if keepsOutput {
                        pill(String(localized: "Storage"), icon: "hard-drive") { destination = .storage }
                    }
                }
                .padding(.horizontal, PageMetrics.margin)
                .padding(.vertical, MobileSpacing.xSmall)
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
    }

    /// A count above zero follows the name, as the project page's Git pill counts its changes.
    private func pill(_ title: String, icon: String, count: Int? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                LucideIcon(name: icon, size: 15).foregroundStyle(MobileStyle.muted)
                Text(verbatim: count.map { $0 > 0 ? "\(title) · \($0.formatted())" : title } ?? title)
            }
        }
        .buttonStyle(MobileCapsuleButtonStyle())
    }

    private enum MachineLink: CaseIterable, Identifiable {
        case projects, files, devices, processes, usage, storage

        var id: Self { self }
    }

    @ViewBuilder private func linkRow(_ link: MachineLink) -> some View {
        switch link {
        case .projects:
            row(
                String(localized: "Projects"), icon: "folders",
                value: projects.listed.isEmpty ? nil : "\(projects.listed.count)"
            ) {
                destination = .projects
            }
        case .files:
            row(String(localized: "Files"), icon: "folder") { destination = .files }
                .disabled(!session.connected)
        case .devices:
            row(
                String(localized: "Devices"), icon: "tablet-smartphone", value: devicesValue,
                highlighted: devices.runningCount > 0
            ) {
                destination = .devices
            }
        case .processes:
            row(String(localized: "Processes"), icon: "activity") { destination = .processes }
        case .usage:
            usageRow
        case .storage:
            if keepsOutput {
                row(String(localized: "Storage"), icon: "hard-drive") { destination = .storage }
            }
        }
    }

    /// What belongs to the machine itself, in the desktop's order: keep awake, the connection, the local network and
    /// the agents.
    private enum MachineSetting: Identifiable {
        case keepAwake, onBattery, closedLid, display, connection, lanDoor, startFolder, agents

        var id: Self { self }
    }

    private var settingRows: [MachineSetting] {
        var rows: [MachineSetting] = []
        if let keepAwake = endpoint.keepAwake {
            rows.append(.keepAwake)
            if keepAwake.mode != .off {
                rows.append(.onBattery)
                if endpoint.closedLid != nil { rows.append(.closedLid) }
            }
            if keepAwake.mode == .always { rows.append(.display) }
        }
        rows.append(.connection)
        if endpoint.lanDoor != nil { rows.append(.lanDoor) }
        if endpoint.canSetStartFolder { rows.append(.startFolder) }
        rows.append(.agents)
        return rows
    }

    @ViewBuilder private func settingRow(_ setting: MachineSetting) -> some View {
        switch setting {
        case .keepAwake, .onBattery, .closedLid, .display:
            keepAwakeRow(setting).modifier(MachinePageRow())
        case .connection:
            HStack(spacing: MobileSpacing.medium) {
                Text("Connection").font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                Text(connectionValue).font(.subheadline).foregroundStyle(MobileStyle.muted).lineLimit(1)
            }
            .modifier(MachinePageRow())
            .accessibilityElement(children: .combine)
        case .lanDoor:
            lanDoorRow.modifier(MachinePageRow())
        case .startFolder:
            MachineStartFolderRow(endpoint: endpoint, connected: session.connected).modifier(MachinePageRow())
        case .agents:
            row(String(localized: "Agents"), icon: "bot") { destination = .agents }
        }
    }

    private var reach: String {
        MachineReach.line(
            connected: session.connected, connecting: session.failedAttempts == 0 && session.problem == nil,
            route: session.route, latency: endpoint.latency, problem: session.problem, lastSeen: session.lastSeen)
    }

    private var connectionValue: String {
        guard session.connected else { return String(localized: "Not connected") }
        return session.route?.label ?? String(localized: "Connected")
    }

    @ViewBuilder private var lanDoorRow: some View {
        if let open = endpoint.lanDoor {
            Toggle(
                isOn: Binding(get: { open }, set: { value in Task { await endpoint.setLanDoor(value) } })
            ) {
                MachineSettingLabel(
                    title: String(localized: "Reachable on the local network"),
                    detail: endpoint.lanDoorFixed
                        ? String(localized: "Set when this machine started.")
                        : String(localized: "Devices on the same network connect directly."))
            }
            .disabled(endpoint.lanDoorFixed || endpoint.savingLanDoor || !session.connected)
        }
    }

    private var devicesValue: String? {
        if !endpoint.streamingAllowed || devices.streamingOff { return String(localized: "Streaming off") }
        return devices.runningCount > 0
            ? String(localized: "\(devices.runningCount) running", comment: "Devices running") : nil
    }

    private var usageMachines: [UsageMachine] {
        runtime.machines.map { machine in
            let session = runtime.session(for: machine)
            return UsageMachine(id: machine.id, name: session.endpoint.label ?? machine.name, client: session.rpc)
        }
    }

    /// The bars stand on Machines and in Usage itself, not here.
    private var usageRow: some View {
        row(String(localized: "Usage"), icon: "chart-no-axes-column") { destination = .usage }
    }

    @ViewBuilder private func keepAwakeRow(_ setting: MachineSetting) -> some View {
        if let keepAwake = endpoint.keepAwake {
            switch setting {
            case .keepAwake:
                HStack(spacing: MobileSpacing.medium) {
                    MachineSettingLabel(title: String(localized: "Keep awake"))
                    Picker(
                        "Keep awake",
                        selection: Binding(
                            get: { keepAwake.mode }, set: { mode in changeKeepAwake { $0.mode = mode } })
                    ) {
                        ForEach(KeepAwakeMode.choices(current: keepAwake.mode), id: \.self) {
                            Text($0.label).tag($0)
                        }
                    }
                    .pickerStyle(.menu)
                    .labelsHidden()
                    .disabled(endpoint.savingKeepAwake)
                }
            case .onBattery:
                Toggle(
                    isOn: Binding(
                        get: { keepAwake.onBattery }, set: { value in changeKeepAwake { $0.onBattery = value } })
                ) {
                    MachineSettingLabel(title: String(localized: "Also on battery"))
                }
                .disabled(endpoint.savingKeepAwake)
            case .closedLid:
                if let closedLid = endpoint.closedLid {
                    closedLidRow(keepAwake, closedLid)
                }
            default:
                Toggle(
                    isOn: Binding(
                        get: { keepAwake.displayApplies && keepAwake.display },
                        set: { value in changeKeepAwake { $0.display = value } })
                ) {
                    MachineSettingLabel(title: String(localized: "Keep display on"))
                }
                .disabled(endpoint.savingKeepAwake || !keepAwake.onBattery)
            }
        }
    }

    /// The rule behind it can only be installed on the Mac itself, so until then the switch says where.
    private func closedLidRow(_ keepAwake: MachineKeepAwake, _ closedLid: MachineClosedLid) -> some View {
        Toggle(
            isOn: Binding(
                get: { closedLid.ruleInstalled && keepAwake.lidClosed },
                set: { value in changeKeepAwake { $0.lidClosed = value } })
        ) {
            MachineSettingLabel(
                title: String(localized: "Also with the lid closed"),
                detail: closedLid.ruleInstalled
                    ? String(
                        localized: "The Mac keeps running with its lid closed while it stays awake.")
                    : String(localized: "Allow it once in Ruimte on the Mac, under Settings, Agents."))
        }
        .disabled(endpoint.savingKeepAwake || !closedLid.ruleInstalled)
    }

    private func changeKeepAwake(_ change: (inout MachineKeepAwake) -> Void) {
        guard var next = endpoint.keepAwake else { return }
        change(&next)
        Task { await endpoint.setKeepAwake(next) }
    }

    private func row(
        _ title: String, icon: String, value: String? = nil, highlighted: Bool = false, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            MachineLinkLabel(title: title, icon: icon, value: value, highlighted: highlighted)
        }
        .buttonStyle(.plain)
    }
}

/// The padding of a row on a machine's page, so a setting, a banner and a link stand on one edge and one height.
struct MachinePageRow: ViewModifier {
    @ScaledMetric(relativeTo: .subheadline) private var height = MobileMetrics.rowHeight

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, MobileSpacing.cardPadding)
            .padding(.vertical, MobileSpacing.small)
            .frame(maxWidth: .infinity, minHeight: height, alignment: .leading)
    }
}

struct MachineSettingLabel: View {
    let title: String
    var detail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: title).font(.subheadline).foregroundStyle(MobileStyle.text)
            if let detail {
                Text(verbatim: detail).font(.caption).foregroundStyle(MobileStyle.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct MachineProblemRow: View {
    let problem: String
    var reconnect: (() -> Void)?

    var body: some View {
        HStack(spacing: MobileSpacing.medium) {
            HStack(alignment: .firstTextBaseline, spacing: MobileSpacing.medium) {
                MobileStatusGlyph(tone: .error, symbol: "triangle-alert").centeredOnFirstLine(of: .subheadline)
                Text(verbatim: problem).font(.subheadline).foregroundStyle(MobileStyle.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let reconnect {
                Button("Reconnect", action: reconnect).buttonStyle(.mobileCapsuleSmall)
            }
        }
        .modifier(MachinePageRow())
    }
}

struct MachineLinkLabel: View {
    let title: String
    let icon: String
    var value: String?
    var highlighted = false
    var limits = MachineLimits()
    @ScaledMetric(relativeTo: .subheadline) private var column = MobileMetrics.statusColumn

    var body: some View {
        VStack(alignment: .leading, spacing: MobileSpacing.small) {
            HStack(spacing: MobileSpacing.medium) {
                MobileStatusGlyph(tone: .idle, symbol: icon).accessibilityHidden(true)
                Text(verbatim: title).font(.subheadline).foregroundStyle(MobileStyle.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let value {
                    Text(verbatim: value).font(.caption).monospacedDigit()
                        .foregroundStyle(highlighted ? MobileStyle.positive : MobileStyle.muted)
                }
                Image(lucide: "chevron-right", size: 12).foregroundStyle(MobileStyle.faint).accessibilityHidden(true)
            }
            if !limits.lines.isEmpty || limits.accountsUnavailable {
                MachineLimitList(limits: limits).padding(.leading, column + MobileSpacing.medium)
            }
        }
        .modifier(MachinePageRow())
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

struct MachineLimitList: View {
    let limits: MachineLimits

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(limits.lines) { MachineLimitRow(line: $0) }
            if limits.accountsUnavailable {
                Text(
                    "Account status unavailable",
                    comment: "Under a machine's limits when it could not list its accounts"
                )
                .font(.caption).foregroundStyle(MobileStyle.faint)
            }
        }
    }
}

/// One account: its CLI's mark, its dot when the CLI has more than one, its name, and its five hour window above its
/// week, each with what it used and amber once it comes close. At the largest text sizes the bars go under the name.
struct MachineLimitRow: View {
    let line: MachineLimitLine
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .caption) private var nameWidth: CGFloat = 104
    @ScaledMetric(relativeTo: .caption) private var markSize: CGFloat = 12
    @ScaledMetric(relativeTo: .caption2) private var percentWidth: CGFloat = 34

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 6) {
                    name
                    value
                }
            } else {
                HStack(spacing: 10) {
                    name.frame(width: nameWidth, alignment: .leading)
                    value
                }
            }
        }
        .font(.caption)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenName)
        .accessibilityValue(spokenValue)
    }

    private var name: some View {
        HStack(spacing: 6) {
            ProviderMark(provider: line.kind, accountColor: line.color, size: markSize)
            Text(line.name).lineLimit(1).truncationMode(.tail)
        }
    }

    @ViewBuilder private var value: some View {
        switch line.content {
        case .bars(let session, let week):
            HStack(spacing: 8) {
                VStack(spacing: 4) {
                    bar(session, color: MobileStyle.text)
                    bar(week, color: MobileStyle.muted)
                }
                VStack(alignment: .trailing, spacing: 0) {
                    percent(session, color: MobileStyle.text)
                    percent(week, color: MobileStyle.muted)
                }
                .frame(width: percentWidth, alignment: .trailing)
            }
        case .status(let status):
            Text(status).foregroundStyle(MobileStyle.faint).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder private func bar(_ bar: MachineLimitLine.Bar?, color: Color) -> some View {
        if let bar {
            ShareBar(fraction: bar.used, color: bar.used >= 0.8 ? MobileStyle.statusNeedsYou : color, height: 4)
        } else {
            Color.clear.frame(height: 4)
        }
    }

    private func percent(_ bar: MachineLimitLine.Bar?, color: Color) -> some View {
        let close = (bar?.used ?? 0) >= 0.8
        return Text(
            bar.map { Format.percent(($0.used * 100).rounded()) }
                ?? String(localized: "n/a", comment: "In place of a limit window the CLI does not have")
        )
        .font(.caption2)
        .monospacedDigit()
        .foregroundStyle(bar == nil ? MobileStyle.faint : close ? MobileStyle.statusNeedsYou : color)
        .lineLimit(1)
    }

    private var spokenName: String {
        let provider = usageProviderName(line.kind)
        return line.name == provider ? provider : "\(provider), \(line.name)"
    }

    private var spokenValue: String {
        switch line.content {
        case .status(let status):
            return status
        case .bars(let session, let week):
            let used = { (bar: MachineLimitLine.Bar) in Format.percent((bar.used * 100).rounded()) }
            switch (session, week) {
            case (let session?, let week?):
                return String(
                    localized: "5 hours \(used(session)) used, week \(used(week)) used",
                    comment: "A CLI account's two limit windows as VoiceOver reads them")
            case (let session?, nil):
                return String(localized: "5 hours \(used(session)) used", comment: "A CLI account's session window")
            case (nil, let week?):
                return String(localized: "Week \(used(week)) used", comment: "A CLI account's weekly window")
            case (nil, nil):
                return ""
            }
        }
    }
}

struct MachineLimitLegend: View {
    var body: some View {
        HStack(spacing: 8) {
            VStack(spacing: 2) {
                Capsule().fill(MobileStyle.text).frame(width: 14, height: 3)
                Capsule().fill(MobileStyle.muted).frame(width: 14, height: 3)
            }
            Text(
                "Top: 5 hours · Bottom: week · percent used",
                comment: "Explains the two bars of each account on a machine card")
        }
        .font(.caption)
        .foregroundStyle(MobileStyle.muted)
        .accessibilityHidden(true)
    }
}

struct MachineUpdateBanner: View {
    let update: EndpointUpdate
    let install: MachineInstallStep
    let start: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(lucide: update.status == "error" ? "triangle-alert" : "download", size: 16)
                    .foregroundStyle(update.status == "error" ? MobileStyle.statusNeedsYou : MobileStyle.statusRunning)
                    .centeredOnFirstLine(of: .subheadline)
                VStack(alignment: .leading, spacing: 2) {
                    Text(
                        install == .started
                            ? String(localized: "Installing. The machine comes back on the new version in a moment.")
                            : update.headline ?? ""
                    )
                    .font(.subheadline)
                    if let note = update.note, install != .started {
                        Text(note).font(.caption).foregroundStyle(MobileStyle.muted)
                    }
                }
            }
            Spacer(minLength: 8)
            if let action = update.action, install != .started {
                Button(action: start) {
                    if install == .asking || install == .installing {
                        ProgressView()
                    } else {
                        Text(action)
                    }
                }
                .buttonStyle(.mobileCapsuleSmallProminent)
                .disabled(install == .asking || install == .installing)
            }
        }
        .padding(.vertical, 2)
    }
}
