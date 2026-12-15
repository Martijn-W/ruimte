import RuimtePulsar
import RuimteTransport
import SwiftUI

struct WorkspacePage: View {
    @Bindable var navigation: WorkspaceNavigation
    /// The router the page stands in: on an iPad the list opens views beside it instead of over it.
    let navigator: any ProjectNavigator
    var settingsLink: SettingsLink?
    var gitLines: ProjectGitLines?
    /// What the iPhone's card for a machine that does not answer opens its diagnostics with.
    var runtime: AppRuntime?
    private var workspace: MobileWorkspace { navigation.workspace }
    @State private var showDiagnostics = false
    @Environment(\.dismiss) private var dismiss
    @State private var iconView: ProjectItem?
    @State private var settingsView: ProjectItem?
    @State private var renamed: ProjectItem?
    @State private var renameText = ""
    @State private var deleteView: ViewDeletion?
    @State private var showProcesses = false
    @State private var forkProblem: String?
    @State private var listState: ProjectListState
    @State private var newView: NewViewResult?
    /// A view New view made that opens once its settings asked what it shows.
    @State private var openAfterSettings: String?
    @State private var afterSettings: AfterProjectSettings?
    @State private var closingProject = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.voiceScene) private var voiceScene
    @Environment(\.showRoutines) private var showRoutines

    init(
        navigation: WorkspaceNavigation, navigator: any ProjectNavigator, settingsLink: SettingsLink? = nil,
        gitLines: ProjectGitLines? = nil, runtime: AppRuntime? = nil
    ) {
        _navigation = Bindable(navigation)
        self.navigator = navigator
        self.settingsLink = settingsLink
        self.gitLines = gitLines
        self.runtime = runtime
        _listState = State(initialValue: ProjectListState())
    }

    private var isSidebar: Bool { navigator.placement == .beside }

    var body: some View {
        Group {
            if isSidebar {
                // The machine-lost card stands in the content column, so the sidebar stays usable to go back.
                PhoneProjectList(
                    workspace: workspace, state: listState, views: listedViews,
                    selectedID: navigation.selectedViewID, open: openView, act: act, header: AnyView(sidebarTitle),
                    highlightedID: navigator.highlightedViewID
                )
                .overlay {
                    if !workspace.ready {
                        openingStatus
                    } else if workspace.isScratch && listedViews.isEmpty {
                        noChats
                    }
                }
            } else {
                // The list stands from the first frame of the push. Swapping it in for the status once the project
                // opened, as the push settles, made the bar drop its items for a moment and bring them back.
                PhoneProjectList(
                    workspace: workspace, state: listState, views: listedViews,
                    selectedID: navigation.selectedViewID, open: openView, act: act,
                    header: workspace.isScratch ? nil : AnyView(phonePills), page: true
                )
                .pageBottomBar {
                    if workspace.ready && !machineLost {
                        Spacer()
                        // A new chat lands in the machine's Chats project, so only that project offers one; another
                        // adds a chat as a view.
                        if workspace.isScratch {
                            Button {
                                navigation.newChat = true
                            } label: {
                                Label(String(localized: "New chat"), lucideIcon: "message-square-plus")
                            }
                            .accessibilityIdentifier("project.newChat")
                        } else {
                            Button {
                                navigation.adding = true
                            } label: {
                                Image(lucide: "plus").accessibilityLabel("New view")
                            }
                            .accessibilityIdentifier("project.newView")
                        }
                    }
                }
                .opacity(machineLost ? 0.3 : 1)
                .allowsHitTesting(!machineLost)
                .overlay {
                    if machineLost {
                        EmptyView()
                    } else if !workspace.ready {
                        openingStatus
                    } else if workspace.isScratch && listedViews.isEmpty {
                        noChats
                    }
                }
                .modifier(MobilePageSurface())
            }
        }
        .overlay(alignment: .bottom) {
            if !isSidebar && machineLost {
                MachineLostCard(
                    session: workspace.session, diagnostics: runtime == nil ? nil : { showDiagnostics = true },
                    otherProject: { dismiss() })
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if isSidebar && workspace.ready && !workspace.session.connected {
                    HStack {
                        if workspace.session.failedAttempts >= 3 {
                            Text("Could not reconnect to your machine.").font(.caption)
                            Spacer()
                            Button("Try again") { workspace.session.reconnect() }
                        } else {
                            MobileLoadingRow(String(localized: "Reconnecting to your machine"))
                        }
                    }.frame(maxWidth: .infinity).padding(8).background(.thinMaterial)
                }
                if let notice = workspace.notice {
                    HStack {
                        Text("An agent opened a view").font(.subheadline)
                        Spacer()
                        Button("Go there") {
                            openView(notice.viewId)
                            workspace.notice = nil
                        }
                        Button(String(localized: "Dismiss"), lucideIcon: "x") { workspace.notice = nil }
                            .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                    }.padding().background(.thinMaterial)
                }
                if let problem = workspace.problem, workspace.ready {
                    HStack {
                        Text(problem).font(.caption)
                        Spacer()
                        Button("Try saving again") { Task { await workspace.save() } }
                    }.padding().background(.thinMaterial)
                }
            }
        }
        .navigationTitle(isSidebar ? "" : workspace.title)
        .modifier(PhoneSubtitle(text: isSidebar ? nil : phoneSubtitle))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if isSidebar { sidebarToolbar } else { phoneToolbar }
        }
        .navigationDestination(item: $navigation.openedViewID) { id in viewDestination(id) }
        .task { workspace.start() }
        .onAppear { AppUsage.screen(.screenProject) }
        .onChange(of: workspace.ready, initial: true) { _, ready in
            if ready { navigation.load.shown() }
        }
        .task(id: workspace.ready) {
            await openPendingView()
            await makePendingKind()
            showPendingSheet()
        }
        .onChange(of: navigation.pendingSheet) { _, _ in showPendingSheet() }
        .onChange(of: navigation.pendingKind) { _, _ in Task { await makePendingKind() } }
        .task(id: workspace.ready) {
            guard !isSidebar, workspace.ready, !workspace.isScratch, let gitLines else { return }
            await gitLines.refresh(
                UnifiedProjectRow.ID(machineID: workspace.session.machine.id, projectID: workspace.projectID),
                folder: workspace.folder, client: workspace.client)
        }
        .alert(
            "Could not fork", isPresented: $forkProblem.isPresent(),
            presenting: forkProblem
        ) { _ in
            Button("OK", role: .cancel) { forkProblem = nil }
        } message: { problem in
            Text(problem)
        }
        .mobileSheet(isPresented: $navigation.newChat) {
            NewChatSheet(session: workspace.session) { place in
                guard place.projectID == workspace.projectID else { return }
                navigation.pendingViewID = place.viewID
                Task { await openPendingView() }
            }
        }
        .mobileSheet(isPresented: $iconView.isPresent()) {
            if let item = iconView { ViewIconPicker(workspace: workspace, item: item) }
        }
        .mobileSheet(
            isPresented: $settingsView.isPresent(),
            onDismiss: {
                if let id = openAfterSettings { openView(id) }
                openAfterSettings = nil
            }
        ) {
            if let item = settingsView { ViewSettingsSheet(workspace: workspace, item: item) }
        }
        .mobileSheet(isPresented: phoneSheet($navigation.adding), onDismiss: afterNewView) {
            NewViewSheet(workspace: workspace) { newView = $0 }
        }
        // A sheet everywhere: the page brings its own stack and its own Close and Done, and pushed into the project's
        // stack a second stack threw the navigation off.
        .mobileSheet(isPresented: $navigation.showingSettings) {
            ProjectSettingsPage(workspace: workspace) {
                afterSettings = .launches
                navigation.showingSettings = false
            } closed: {
                afterSettings = .leave
                navigation.showingSettings = false
            }
        }
        .onChange(of: navigation.showingSettings) { _, showing in
            // The next page or the way back waits for this one to be gone.
            guard !showing, let next = afterSettings else { return }
            afterSettings = nil
            if next == .launches { navigation.showingLaunches = true }
            if next == .leave { navigator.leave(navigation) { dismiss() } }
        }
        .mobileSheet(isPresented: $showDiagnostics) {
            if let runtime {
                ClosablePage(isPresented: $showDiagnostics) { ConnectionScreen(runtime: runtime) }
            }
        }
        .modifier(
            ProjectTool(pushed: !isSidebar, isPresented: $navigation.showingUsage) {
                MachineUsagePage(client: workspace.client)
            }
        )
        .modifier(
            ProjectTool(pushed: true, isPresented: phoneSheet($navigation.showingFiles)) {
                ProjectFilesPage(workspace: workspace) { id in
                    navigation.showingFiles = false
                    openView(id)
                }
            }
        )
        .modifier(
            ProjectTool(pushed: !isSidebar, isPresented: $showProcesses) {
                ProcessesPage(
                    client: workspace.client, titles: workspace.nodeTitles, machineName: workspace.session.machine.name
                ) { id in
                    showProcesses = false
                    openView(id)
                }
            }
        )
        .modifier(
            ProjectTool(pushed: true, isPresented: phoneSheet($navigation.showingGit)) {
                GitPage(client: workspace.client, folder: workspace.folder, workspace: workspace) { id in
                    navigation.showingGit = false
                    openView(id)
                }
            }
        )
        .modifier(
            ProjectTool(pushed: !isSidebar, isPresented: $navigation.showingLaunches) {
                LaunchesPage(
                    client: workspace.client, projectID: workspace.projectID, folder: workspace.folder,
                    projectName: workspace.title)
            }
        )
        .modifier(
            ProjectTool(pushed: !isSidebar, isPresented: $navigation.showingOutput) {
                OutputPage(
                    context: OutputContext(workspace: workspace), projectID: workspace.projectID,
                    projectName: workspace.title)
            }
        )
        .alert(String(localized: "Close this project?"), isPresented: $closingProject) {
            Button(String(localized: "Close project"), role: .destructive) { Task { await closeProject() } }
            Button(String(localized: "Cancel"), role: .cancel) {}
        } message: {
            Text("Its terminals and chats stop on the machine, unless another window has it open.")
        }
        .alert(
            renamed?.kind == "subheader" ? "Name the heading" : "Rename view",
            isPresented: $renamed.isPresent()
        ) {
            TextField("Name", text: $renameText)
            Button("Save") {
                guard let id = renamed?.id, !renameText.isEmpty else { return }
                Task {
                    await workspace.updateView(id) {
                        $0.setting("name", .string(renameText)).setting("titleSource", .string("user"))
                    }
                }
                renamed = nil
            }
            Button("Cancel", role: .cancel) { renamed = nil }
        }
        .alert(
            deleteView?.item.kind == "chat" ? "Delete this chat?" : "Delete this view?",
            isPresented: $deleteView.isPresent(),
            presenting: deleteView
        ) { pending in
            Button(pending.item.kind == "chat" ? "Delete chat" : "Delete view", role: .destructive) {
                deleteView = nil
                Task {
                    await workspace.edit { document in
                        var views = document.list("views").filter { $0.stableID != pending.item.id }
                        if views.isEmpty && !workspace.isScratch { views = [newCanvas()] }
                        return document.setting("views", .array(views))
                    }
                    if workspace.problem == nil {
                        await SessionEnding.end(pending.question, session: workspace.session)
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { pending in
            if let warning = pending.question.warning { Text(warning) }
        }
        .alert(
            "This project changed elsewhere", isPresented: Binding(get: { workspace.conflict != nil }, set: { _ in })
        ) {
            Button("Use machine version") { workspace.acceptRemote() }
            Button("Save my version", role: .destructive) { Task { await workspace.keepLocal() } }
        } message: {
            Text(
                "Your edits are kept until you choose. Saving your version replaces conflicting changes on the machine."
            )
        }
    }

    /// The project's menu beside the avatar, so Settings is one tap away here too. The Chats project's folder is the
    /// machine's own, so its menu holds New chat, Output and Usage only. Its entries wait for the project, not the item, so the
    /// item stays the same through a push the project opens during.
    @ToolbarContentBuilder private var phoneToolbar: some ToolbarContent {
        if let runtime, let voiceScene, showsVoice(runtime.voice, scene: voiceScene) {
            ToolbarItem(id: "project.voice", placement: .topBarTrailing) {
                VoiceMicButton(
                    voice: runtime.voice, scene: voiceScene,
                    target: (VoiceTarget(workspace, shown: navigation.openedViewID), workspace.session))
            }
        }
        ToolbarItem(id: "project.menu", placement: .topBarTrailing) {
            Menu {
                Section {
                    Button(String(localized: "Processes"), lucideIcon: "activity") { showProcesses = true }
                    Button(String(localized: "Usage"), lucideIcon: "chart-no-axes-column") {
                        navigation.showingUsage = true
                    }
                }
                if !workspace.isScratch {
                    Section {
                        Button(String(localized: "Project settings"), lucideIcon: "settings-2") {
                            navigation.showingSettings = true
                        }
                        Button(String(localized: "Close project…"), lucideIcon: "x", role: .destructive) {
                            closingProject = true
                        }
                    }
                }
            } label: {
                Image(lucide: "ellipsis")
            }
            .disabled(!workspace.ready)
            .accessibilityLabel("Project menu")
            .accessibilityIdentifier("project.menu")
        }
    }

    /// Files, Git, Launches and Output under the title, as the pills the desktop's panels are on a phone.
    private var phonePills: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: MobileSpacing.small) {
                pill(String(localized: "Files"), icon: "folder", id: "project.files") {
                    navigation.showingFiles = true
                }
                pill(gitPillTitle, icon: "git-branch", id: "project.git") { navigation.showingGit = true }
                pill(String(localized: "Launches"), icon: "rocket", id: "project.launches") {
                    navigation.showingLaunches = true
                }
                if let showRoutines {
                    pill(String(localized: "Routines"), icon: "calendar-clock", id: "project.routines") {
                        showRoutines(
                            RoutineFilter(
                                machineID: workspace.session.machine.id, projectID: workspace.projectID,
                                name: workspace.title))
                    }
                }
                if OutputMachine.answers(workspace.client) {
                    pill(String(localized: "Output"), icon: "package", id: "project.output") {
                        navigation.showingOutput = true
                    }
                }
            }
            .padding(.horizontal, PageMetrics.margin)
            .padding(.vertical, MobileSpacing.xSmall)
        }
        .disabled(!workspace.ready)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var gitPillTitle: String {
        guard let changed = gitLine?.changed, changed > 0 else { return String(localized: "Git") }
        return "\(String(localized: "Git")) · \(changed.formatted())"
    }

    private func pill(_ title: String, icon: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                LucideIcon(name: icon, size: 15).foregroundStyle(MobileStyle.muted)
                Text(verbatim: title)
            }
        }
        .buttonStyle(MobileCapsuleButtonStyle())
        .accessibilityIdentifier(id)
    }

    /// The mic stands in a project whose machine offers Voice, and stays to stop a session this scene runs.
    private func showsVoice(_ voice: VoiceCoordinator, scene: VoiceScene) -> Bool {
        voice.isOwner(scene.id) || voice.offers(machineID: workspace.session.machine.id, client: workspace.client)
    }

    private var openingStatus: some View {
        WorkspaceOpeningStatus(
            workspace: workspace, failure: String(localized: "Could not open project"),
            opening: String(localized: "Opening project"))
    }

    /// A view, or on an iPhone a node its canvas lists, which opens on its own over the list.
    @ViewBuilder private func viewDestination(_ id: String) -> some View {
        if let item = workspace.item(id) {
            ProjectItemPage(workspace: workspace, item: item).id(id)
                .toolbar { NeedsYouToolbarItem(nodeID: id) }
                .toolbar(.hidden, for: .tabBar)
        } else {
            ContentUnavailableView(String(localized: "This view was removed"), lucideIcon: "square-x")
        }
    }

    private var noChats: some View {
        ContentUnavailableView {
            Label(String(localized: "No chats yet"), lucideIcon: "messages-square", iconSize: 48)
        } actions: {
            Button("New chat") { navigation.newChat = true }.disabled(!workspace.session.connected)
        }
    }

    /// Once git answered, the branch with the lines that changed on it, then the machine.
    private var phoneSubtitle: String {
        [workspace.session.machine.name, gitLine?.branchName].compactMap { $0 }.joined(separator: " · ")
    }

    private var gitLine: ProjectGitLine? {
        gitLines?.line(UnifiedProjectRow.ID(machineID: workspace.session.machine.id, projectID: workspace.projectID))
    }

    private var machineLost: Bool {
        MachineLost.isLost(
            connected: workspace.session.connected, failedAttempts: workspace.session.failedAttempts,
            problem: workspace.session.problem)
    }

    private func act(_ action: ProjectRowAction, on item: ProjectItem) {
        switch action {
        case .rename:
            renameText = item.name
            renamed = item
        case .icon: iconView = item
        case .settings: settingsView = item
        case .fork: Task { await fork(item) }
        case .snooze: break
        case .stopTurn:
            Task {
                do {
                    _ = try await workspace.client.request(
                        .chatCancel, payload: .object(["chatId": .string(item.id)]))
                } catch {
                    workspace.problem = error.localizedDescription
                }
            }
        case .delete:
            Task {
                let question = await SessionEnding.question(for: item, client: workspace.client)
                deleteView = ViewDeletion(item: item, question: question)
            }
        }
    }

    /// Opens the chat with the fork sheet up for its last turn that ended, as the desktop's Fork in a row's menu does.
    /// The chat's own screen takes the shared model over, sheet and all.
    private func fork(_ item: ProjectItem) async {
        let id = item.id
        do {
            try await workspace.ensureSession(item)
        } catch {
            forkProblem = error.localizedDescription
            return
        }
        let session = workspace.session
        let model = session.retainChat(ChatModel(client: workspace.client, chatID: id, machineID: session.machine.id))
        defer { session.releaseChat(model) }
        // A chat that never loads is what the five seconds are for; the sheet then has no turn to open on.
        _ = await waitUntil(timeout: .seconds(5)) { (!model.loading && model.info != nil) || model.error != nil }
        guard let turnID = model.presentation.lastSettledTurnID else {
            forkProblem =
                model.error ?? String(localized: "This chat has no turn that ended yet, so there is nothing to fork.")
            return
        }
        model.presentation.forkRequest = ChatForkRequest(turnID: turnID)
        openView(id)
    }

    private func afterNewView() {
        guard let made = newView else { return }
        newView = nil
        switch made {
        case .view(let id): openView(id)
        case .ask(let item):
            openAfterSettings = item.stableID
            settingsView = item.projectItem
        case .heading(let item):
            renameText = ""
            renamed = item.projectItem
        case .file: navigator.present(.files, in: navigation)
        }
    }

    private func makePendingKind() async {
        guard workspace.ready, let kind = navigation.pendingKind else { return }
        navigation.pendingKind = nil
        let item = NewViewFactory.view(kind: kind, existing: workspace.views)
        await workspace.edit { $0.setting("views", .array($0.list("views") + [item])) }
        if workspace.problem == nil { openView(item.stableID) }
    }

    private var listedViews: [ProjectItem] {
        workspace.items.filter { WorkspaceViewSections.isListed($0, selectedID: navigation.selectedViewID) }
    }

    private func openPendingView() async {
        guard workspace.ready, let id = navigation.pendingViewID else { return }
        navigation.pendingViewID = nil
        if await workspace.arrival(of: id) { openView(id) }
    }

    private func openView(_ id: String) {
        navigator.open(view: id, in: navigation, animation: reduceMotion ? nil : .default)
    }

    /// A page of the iPhone's project page; on an iPad its content has a place of its own and it never stands.
    private func phoneSheet(_ binding: Binding<Bool>) -> Binding<Bool> {
        isSidebar ? .constant(false) : binding
    }

    private func closeProject() async {
        do {
            _ = try await workspace.client.request(
                .projectClose, payload: .object(["projectId": .string(workspace.projectID)]))
            navigator.leave(navigation) { dismiss() }
        } catch {
            workspace.problem = error.localizedDescription
        }
    }

    private func showPendingSheet() {
        guard workspace.ready, let sheet = navigation.pendingSheet else { return }
        navigation.pendingSheet = nil
        navigator.present(sheet, in: navigation)
    }

    /// The project's name over its views in the iPad's sidebar, where the bar holds the way back and its buttons.
    private var sidebarTitle: some View {
        Section {
            Text(workspace.isScratch ? String(localized: "Chats") : workspace.title).font(.title3.weight(.semibold))
                .foregroundStyle(MobileStyle.text).lineLimit(1).truncationMode(.tail)
                .padding(.vertical, 8)
                .listRowInsets(EdgeInsets(top: 0, leading: 28, bottom: 0, trailing: 28))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .accessibilityAddTraits(.isHeader)
        }
        .listSectionSeparator(.hidden)
    }

    /// The bar of the project in the iPad's sidebar: its menu with what the iPhone's pills open besides Files and Git,
    /// which stand in the inspector, and a new view (a new chat in the Chats project) as a popover from the plus.
    @ToolbarContentBuilder private var sidebarToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Section {
                    if !workspace.isScratch {
                        Button(String(localized: "Launches"), lucideIcon: "rocket") {
                            navigation.showingLaunches = true
                        }
                    }
                    if OutputMachine.answers(workspace.client) {
                        Button(String(localized: "Output"), lucideIcon: "package") { navigation.showingOutput = true }
                    }
                }
                Button(String(localized: "Processes"), lucideIcon: "activity") { showProcesses = true }
                Button(String(localized: "Usage"), lucideIcon: "chart-no-axes-column") {
                    navigation.showingUsage = true
                }
                if !workspace.isScratch {
                    Section {
                        Button(String(localized: "Project settings"), lucideIcon: "settings-2") {
                            navigation.showingSettings = true
                        }
                    }
                }
            } label: {
                Image(lucide: "ellipsis")
            }
            .accessibilityLabel("Project menu")
            .accessibilityIdentifier("project.menu")
            .disabled(!workspace.ready)
        }
        ToolbarItem(placement: .topBarTrailing) {
            if workspace.isScratch {
                Button(String(localized: "New chat"), lucideIcon: "message-square-plus") { navigation.newChat = true }
                    .disabled(!workspace.ready)
            } else {
                Button(String(localized: "Add view"), lucideIcon: "plus") { navigation.adding = true }
                    .disabled(!workspace.ready)
                    .accessibilityIdentifier("sidebar.newView")
                    .popover(isPresented: $navigation.adding, arrowEdge: .top) {
                        NewViewSheet(workspace: workspace) { newView = $0 }
                            .frame(minWidth: 380, minHeight: 460)
                            .modifier(MobileSheetSurface())
                    }
                    .onChange(of: navigation.adding) { _, adding in
                        if !adding { afterNewView() }
                    }
            }
        }
    }
}

/// A tool of a project: pushed over the iPhone's project page with the amber button on it, a sheet beside the iPad's
/// list.
private struct ProjectTool<Page: View>: ViewModifier {
    let pushed: Bool
    @Binding var isPresented: Bool
    @ViewBuilder let page: () -> Page

    func body(content: Content) -> some View {
        if pushed {
            content.navigationDestination(isPresented: $isPresented) {
                page().toolbar { NeedsYouToolbarItem() }
            }
        } else {
            content.mobileSheet(isPresented: $isPresented) {
                ClosablePage(isPresented: $isPresented) { page() }
            }
        }
    }
}

extension EnvironmentValues {
    /// The routines of a project, which its Routines pill opens; nil where no page of routines stands to push.
    @Entry var showRoutines: ((RoutineFilter?) -> Void)?
}

struct ClosablePage<Page: View>: View {
    @Binding var isPresented: Bool
    @ViewBuilder let page: Page

    var body: some View {
        NavigationStack {
            page.toolbar {
                ToolbarItem(placement: .confirmationAction) { Button(role: .close) { isPresented = false } }
            }
        }
    }
}

/// A second line under a page's title: the machine of a project, or the project of a view or a panel.
struct PhoneSubtitle: ViewModifier {
    let text: String?

    func body(content: Content) -> some View {
        if let text { content.navigationSubtitle(text) } else { content }
    }
}

private enum AfterProjectSettings {
    case launches, leave
}

private struct ViewDeletion {
    let item: ProjectItem
    let question: SessionEnding.Question
}

func newCanvas() -> JSONValue {
    .object([
        "id": .string("canvas-" + UUID().uuidString), "kind": .string("canvas"), "name": .string("Canvas"),
        "nodes": .array([]), "texts": .array([]), "edges": .array([]), "layouts": .array([]),
    ])
}

/// A new node beside the others, or centered on `center` on the grid, the middle of what the canvas shows.
func newCanvasNode(
    kind: String, title: String, after nodes: [JSONValue], extra: [String: JSONValue] = [:], center: CGPoint? = nil
) -> JSONValue {
    let right = nodes.map { $0.number("x") + $0.number("w") }.max() ?? -40
    let width: Double = kind == "chat" ? 480 : 400
    let height: Double = 300
    let origin = center.map {
        (x: CanvasEditing.snap($0.x - width / 2), y: CanvasEditing.snap($0.y - height / 2))
    }
    var node: [String: JSONValue] = [
        "id": .string(kind + "-" + UUID().uuidString), "kind": .string(kind), "title": .string(title),
        "titleSource": .string("user"), "x": .number(origin?.x ?? right + 40), "y": .number(origin?.y ?? 0),
        "w": .number(width), "h": .number(height),
    ]
    node.merge(extra) { _, new in new }
    return .object(node)
}

struct WorkspaceOpeningStatus: View {
    let workspace: MobileWorkspace
    let failure: String
    let opening: String

    var body: some View {
        if let problem = workspace.problem
            ?? (workspace.session.failedAttempts >= 3 ? String(localized: "Could not connect to your machine.") : nil)
        {
            ContentUnavailableView {
                Label(failure, lucideIcon: "triangle-alert", iconSize: 48)
            } description: {
                Text(problem)
            } actions: {
                Button("Try again") {
                    if workspace.session.connected {
                        Task { await workspace.open() }
                    } else {
                        workspace.problem = nil
                        workspace.session.reconnect()
                    }
                }
            }
        } else {
            MobileLoadingRow(opening)
        }
    }
}

struct ProjectItemPage: View {
    let workspace: MobileWorkspace
    let item: ProjectItem
    /// Opened outside the project's list, from Now, Search or a notification, so the title names the project.
    var showsProject = false
    var projectName: String?
    /// The canvas a node was opened from, which its title names with the project, as "Main · Ruimte".
    var canvasName: String?
    /// A selection or a line set on a canvas from outside its gestures, for the design harness.
    var canvasPreset = CanvasPreset()
    @State private var renaming = false
    @State private var renameText = ""
    @State private var ending = false
    @State private var ready = false
    @State private var problem: String?
    @State private var selectedMember: String?
    private var isPresent: Bool { !workspace.ready || workspace.item(item.id) != nil }
    private var current: ProjectItem { workspace.item(item.id) ?? item }
    var body: some View {
        Group {
            if !isPresent {
                ContentUnavailableView(
                    String(localized: "This view was removed"), lucideIcon: "square-x",
                    description: Text("Return to the project to choose another view."))
            } else if current.kind == "chat" {
                VStack(spacing: 0) {
                    if let problem {
                        SessionErrorBanner(message: problem) { Task { await prepare() } }
                    }
                    ChatScreen(
                        client: workspace.client, chatID: current.id, title: title, isPrepared: ready,
                        workspace: workspace)
                }
            } else if current.kind == "design" {
                if let design = workspace.rawItem(current.id).flatMap({
                    DesignPlace($0, canvasID: current.isView ? nil : canvasHolding.stableID)
                }) {
                    DesignPage(workspace: workspace, design: design, title: title)
                } else {
                    ContentUnavailableView(
                        String(localized: "No folder for this design"), lucideIcon: "swatch-book",
                        description: Text("Open this design in Ruimte on the machine to give it a folder."))
                }
            } else if let problem {
                ContentUnavailableView {
                    Label(String(localized: "Could not open"), lucideIcon: "triangle-alert", iconSize: 48)
                } description: {
                    Text(problem)
                } actions: {
                    Button("Retry") { Task { await prepare() } }
                }
            } else {
                // The page stands with its content, and so its bar, from the first frame of the push. Swapping a
                // spinner for it once the session is there made the bar drop its items as the push settled.
                content.overlay {
                    if !ready && ProjectKinds.waitsForSession(current.kind) {
                        MobileLoadingRow(String(localized: "Opening"))
                    }
                }
            }
        }
        .modifier(MobilePageSurface())
        .accessibilityIdentifier("workspace.destination.\(item.id)")
        .navigationDestination(item: $selectedMember) { id in
            if let node = workspace.item(id) {
                ProjectItemPage(workspace: workspace, item: node)
            }
        }
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        .modifier(PhoneSubtitle(text: Self.ownsSubtitle.contains(current.kind) ? nil : shownSubtitle))
        .onAppear {
            workspace.session.attention.focus(item.id)
            Task { await workspace.session.markSeen(item.id) }
        }
        .onDisappear { workspace.session.attention.blur(item.id) }
        .task(id: "\(workspace.session.generation):\(workspace.ready)") { await prepare() }
        .alert("Rename", isPresented: $renaming) {
            TextField("Name", text: $renameText)
            Button("Save") { Task { await rename(to: renameText) } }
            Button("Cancel", role: .cancel) {}
        }
        .alert("End this terminal?", isPresented: $ending) {
            Button("End terminal", role: .destructive) {
                Task { await SessionEnding.endTerminals([current.id], client: workspace.client) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Its shell ends on the machine, with everything running in it. The view stays, to start it again.")
        }
    }

    /// A view takes the name itself; a node on a canvas takes it as its title.
    private func rename(to typed: String) async {
        let name = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        let id = current.id
        if current.isView {
            await workspace.updateView(id) {
                $0.setting("name", .string(name)).setting("titleSource", .string("user"))
            }
            return
        }
        await workspace.updateView(canvasHolding.stableID) { view in
            view.setting(
                "nodes",
                .array(
                    view.list("nodes").map {
                        $0.stableID == id
                            ? $0.setting("title", .string(name)).setting("titleSource", .string("user")) : $0
                    }))
        }
    }

    /// An ended shell starts over as a new session under the same id, as the desktop restarts it.
    private func restartTerminal() async {
        _ = try? await workspace.client.request(.sessionKill, payload: .object(["sessionId": .string(current.id)]))
        do {
            try await workspace.ensureSession(current)
        } catch {
            problem = error.localizedDescription
        }
    }

    @ViewBuilder private var content: some View {
        switch current.kind {
        case "canvas":
            CanvasPage(workspace: workspace, viewID: current.id, subtitle: shownSubtitle, preset: canvasPreset)
        case "terminal":
            TerminalScreen(
                client: workspace.client, sessionID: current.id, title: title, isPrepared: ready,
                held: workspace.heldCommands[current.id].map { command in
                    TerminalHeldCommand(command: command, enabled: workspace.session.connected) {
                        Task { await workspace.runHeldCommand(current.id) }
                    }
                },
                viewActions: TerminalViewActions(
                    rename: {
                        renameText = title
                        renaming = true
                    },
                    restart: restartTerminal,
                    end: { ending = true }),
                command: workspace.rawItem(current.id).flatMap { ($0["node"] ?? $0)["command"]?.stringValue },
                subtitle: shownSubtitle)
        case "browser":
            if current.browserOwner != nil {
                ContentUnavailableView {
                    Label {
                        Text("Could not reach the project's machine")
                    } icon: {
                        Image(lucide: "unplug", size: 48)
                    }
                } description: {
                    Text("Open this browser in Ruimte on the machine running the session.")
                }
            } else {
                BrowserPage(url: current.url ?? "", machineName: workspace.session.machine.name) {
                    // Asked at each navigation, since the machine says what it answers only once its link is open.
                    guard PortSite.available(on: workspace.client) else { return nil }
                    return PortSite.of(
                        client: workspace.client, machineID: workspace.session.machine.id,
                        projectID: workspace.projectID)
                }
            }
        case "device":
            DeviceViewPage(
                client: workspace.client, reference: workspace.storedView(current.id)?.deviceReference,
                subtitle: shownSubtitle)
        case "file":
            FileContentPage(
                client: workspace.client, path: absolutePath(current.path ?? ""),
                project: FilesProject(workspace: workspace),
                isView: current.isView, projectName: projectTitle)
        case "note": NotePage(workspace: workspace, nodeID: current.id, bodyText: current.body ?? "")
        case "drawing":
            DrawingEditorPage(
                client: workspace.client, machineID: workspace.session.machine.id,
                projectID: workspace.projectID, viewID: current.viewId ?? current.id)
        case "diagram":
            RenderDocumentPage(
                client: workspace.client, projectID: workspace.projectID,
                viewID: current.viewId ?? current.id, kind: current.kind,
                agent: workspace.isScratch
                    ? nil : DiagramAgentTarget(workspace: workspace, item: current, title: title),
                openChat: { selectedMember = $0 })
        case "group":
            MobileList {
                ForEach(members, id: \.stableID) { node in
                    Button {
                        selectedMember = node.stableID
                    } label: {
                        Label {
                            Text(node.text("title")).lineLimit(1).truncationMode(.tail)
                        } icon: {
                            WorkspaceViewIcon(item: node)
                        }
                        .modifier(MobileSidebarLabel(disclosure: true))
                    }
                    .modifier(MobileSidebarRow())
                }
            }
            .overlay {
                if ready && members.isEmpty {
                    ContentUnavailableView(
                        String(localized: "Nothing in this group"), lucideIcon: "layout-grid",
                        description: Text("Nodes inside its frame on the canvas are listed here."))
                }
            }
        case "artifact" where OutputMachine.answers(workspace.client):
            // The reference is one person's on one machine, so a teammate's copy of the view has none.
            if let reference = current.artifact {
                OutputItemPage(
                    context: OutputContext(workspace: workspace), artifactID: reference.id, title: title,
                    pinned: reference.version)
            } else {
                ContentUnavailableView(
                    String(localized: "Not on this machine"), lucideIcon: "package",
                    description: Text("Output stays on the machine that made it."))
            }
        default:
            ContentUnavailableView(
                String(localized: "A newer view"), lucideIcon: "circle-question-mark",
                description: Text(
                    "Open this view in a newer Ruimte. Editing this project keeps its content."))
        }
    }

    private var canvasHolding: JSONValue {
        workspace.views.first { $0.list("nodes").contains { $0.stableID == item.id } } ?? .object([:])
    }

    /// The nodes inside a group's frame, which the document alone can say.
    private var members: [JSONValue] {
        CanvasEditing.members(of: workspace.rawItem(current.id) ?? .null, in: canvasHolding)
    }

    /// The project, and what kind of view this is unless it is a chat, as "Ruimte · Canvas".
    private var subtitle: String {
        current.kind == "chat" ? projectTitle : "\(projectTitle) · \(ProjectKinds.label(current.kind))"
    }
    private var projectTitle: String { workspace.ready ? workspace.title : projectName ?? workspace.title }

    /// What stands under the title: the project and kind when opened from elsewhere, the canvas and project for a
    /// node opened from its canvas.
    private var shownSubtitle: String? {
        showsProject ? subtitle : canvasName.map { "\($0) · \(projectTitle)" }
    }

    /// Kinds whose page says more under its title than this page knows, such as its state or address. A subtitle set
    /// here would win over theirs, so they set it themselves.
    private static let ownsSubtitle: Set<String> = ["canvas", "browser", "device", "file", "terminal"]
    private var title: String { current.name }
    private func absolutePath(_ path: String) -> String {
        path.hasPrefix("/") || path.hasPrefix("~") ? path : workspace.folder + "/" + path
    }
    private func prepare() async {
        guard workspace.ready, isPresent else { return }
        let needsSession = ["chat", "terminal"].contains(current.kind)
        guard !needsSession || workspace.session.connected else { return }
        do {
            try await workspace.ensureSession(current)
            guard !Task.isCancelled, isPresent else { return }
            ready = true
            problem = nil
        } catch { if !Task.isCancelled { problem = error.localizedDescription } }
    }
}

struct NotePage: View {
    let workspace: MobileWorkspace
    let nodeID: String
    @State var bodyText: String
    @State private var editing = false
    var body: some View {
        Group {
            if editing {
                TextEditor(text: $bodyText).padding()
            } else {
                ScrollView {
                    Text((try? AttributedString(markdown: bodyText)) ?? AttributedString(bodyText)).frame(
                        maxWidth: .infinity, alignment: .leading
                    ).padding().textSelection(.enabled)
                }
            }
        }.toolbar {
            Button(editing ? "Save" : "Edit") {
                if editing {
                    Task {
                        if let view = workspace.views.first(where: {
                            $0.list("nodes").contains(where: { $0.stableID == nodeID })
                        }) {
                            await workspace.updateView(view.stableID) {
                                $0.setting(
                                    "nodes",
                                    .array(
                                        $0.list("nodes").map {
                                            $0.stableID == nodeID ? $0.setting("body", .string(bodyText)) : $0
                                        }))
                            }
                        }
                        if workspace.problem == nil { editing = false }
                    }
                } else {
                    editing = true
                }
            }
        }
    }
}

extension EnvironmentValues {
    @Entry var openMobileWorkspace = OpenMobileWorkspaceAction()
}

struct OpenMobileWorkspaceAction: Equatable {
    private let id: String?
    private let action: (MobileWorkspace, String?) -> Void

    init(id: String? = nil, action: @escaping (MobileWorkspace, String?) -> Void = { _, _ in }) {
        self.id = id
        self.action = action
    }

    func callAsFunction(_ workspace: MobileWorkspace, view: String? = nil) {
        action(workspace, view)
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id
    }
}
