import AVKit
import PDFKit
import RuimtePulsar
import RuimteShared
import RuimteTransport
import RuimteVoice
import SwiftUI
import UniformTypeIdentifiers
import WebKit

struct MachineFilesPage: View {
    let client: any MachineRequesting
    let path: String
    /// The project these files are in, which adds mentions, views of their own and deleting; nil on a machine's files.
    var project: FilesProject?
    var marks: GitRepositories?
    @State private var state = RemotePageState()
    @State private var listing: FsListResult?
    @AppStorage(Settings.showHiddenFiles) private var hidden
    @State private var search = ""
    @State private var selectedEntry: FileDestination?
    @State private var finding = false
    @State private var deleting: String?
    @State private var note: String?
    @State private var found: FilesFound?
    @State private var naming: FilesNaming?
    @State private var diff: GitDiffTarget?
    @Environment(\.filesTrail) private var trail
    private struct FileDestination: Hashable {
        let path: String
        let directory: Bool
    }
    private var entries: [FsEntry] {
        listing?.entries.filter {
            search.isEmpty || $0.name.localizedCaseInsensitiveContains(search)
        } ?? []
    }
    /// Folders above files, each group by name, as the desktop's panel orders a folder.
    private var ordered: [FsEntry] {
        entries.sorted { left, right in
            let leftFolder = left.kind == .directory
            if leftFolder != (right.kind == .directory) { return leftFolder }
            return left.name.localizedStandardCompare(right.name) == .orderedAscending
        }
    }

    /// The folders from the top of the project, or of the machine, down to this one.
    private var steps: [String] {
        let resolved = listing?.path ?? path
        let style = MachinePath(inferring: resolved)
        var chain = [resolved]
        let root = project?.folder
        while let last = chain.last, last != root, style.parent(last) != last, chain.count < 24 {
            if let root, !last.hasPrefix(root) { break }
            chain.append(style.parent(last))
        }
        return chain.reversed()
    }

    /// Files at the top of a project or a machine, the folder's name below it.
    private var title: String {
        let resolved = listing?.path ?? path
        if path == "~" || resolved == project?.folder { return String(localized: "Files") }
        return MachinePath(inferring: resolved).name(resolved)
    }

    /// The project under Files, and under a folder of it, "Files · Ruimte".
    private var subtitle: String? {
        guard let project else { return nil }
        let name = project.workspace.title
        return title == String(localized: "Files") ? name : "\(String(localized: "Files")) · \(name)"
    }

    var body: some View {
        let fileMarks = GitFileMarks(marks?.checkouts ?? [])
        let steps = steps
        PageList {
            PageCrumbs(steps: steps.map { MachinePath(inferring: $0).name($0) }) { index in
                trail?.pop(to: steps[index])
            }
            RemotePageStatus(state: state) { Task { await load() } }
            if let note {
                PageNote(text: note)
            }
            if let found, !search.isEmpty {
                foundRows(found, marks: fileMarks)
            } else {
                folderRows(fileMarks)
            }
        }
        .navigationTitle(title)
        .modifier(PhoneSubtitle(text: subtitle))
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $selectedEntry) { entry in
            Group {
                if entry.directory {
                    MachineFilesPage(client: client, path: entry.path, project: project, marks: marks)
                } else {
                    FileContentPage(client: client, path: entry.path, project: project)
                }
            }
            .toolbar { NeedsYouToolbarItem() }
        }
        .navigationDestination(isPresented: $finding) {
            FileGrepPage(client: client, cwd: listing?.path ?? path, project: project, query: search)
        }
        .navigationDestination(item: $diff) { target in
            GitDiffPage(client: client, target: target, project: project)
                .toolbar { NeedsYouToolbarItem() }
        }
        .modifier(FileDeleteConfirmation(client: client, path: $deleting) { Task { await load() } })
        .modifier(
            FileNamingPrompt(client: client, naming: $naming, projectID: project?.workspace.projectID) {
                Task { await load() }
            }
        )
        // In the bar at the bottom, where it stays put while the page slides in; a drawer under the title moved with it.
        .searchable(text: $search, prompt: Text(searchPrompt))
        .toolbar {
            DefaultToolbarItem(kind: .search, placement: .bottomBar)
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if project != nil {
                        Button(String(localized: "Find in files"), lucideIcon: "search") { finding = true }
                    }
                    Toggle(isOn: $hidden) {
                        Label(String(localized: "Show hidden and ignored files"), lucideIcon: "eye-off")
                    }
                    Divider()
                    if project != nil {
                        Button(String(localized: "New file…"), lucideIcon: "file-plus") {
                            naming = .newFile(in: listing?.path ?? path)
                        }
                        Button(String(localized: "New folder…"), lucideIcon: "folder-plus") {
                            naming = .newFolder(in: listing?.path ?? path)
                        }
                        Divider()
                    }
                    Button(String(localized: "Refresh"), lucideIcon: "rotate-cw") { Task { await load() } }
                } label: {
                    Label(String(localized: "File options"), lucideIcon: "ellipsis")
                }
            }
        }
        .onAppear {
            trail?.register(listing?.path ?? path) { selectedEntry = nil }
        }
        .onChange(of: listing?.path) { _, resolved in
            if let resolved { trail?.register(resolved) { selectedEntry = nil } }
        }
        .task(id: "\(path):\(hidden)") {
            await RemotePageLifecycle.run(
                client: client, events: [.fsChanged],
                matches: RemotePageLifecycle.typed(FsChangedEvent.self) { event in
                    let resolved = listing?.path ?? path
                    return MachinePath(inferring: resolved).isBelow(resolved, root: event.root)
                },
                watch: { fsWatch(path: listing?.path ?? path) },
                start: { if path == "~" { await load() } }, load: load)
        }
        .task(id: search) { await find() }
        .refreshable { await load() }
    }

    /// The prompt of the filter, which names the folder it searches below the top.
    private var searchPrompt: String {
        title == String(localized: "Files")
            ? String(localized: "Filter files") : String(localized: "Filter in \(title)")
    }

    /// What the machine found by name under this folder, each with the folder it is in, and the way on to the text
    /// of the files.
    @ViewBuilder private func foundRows(_ found: FilesFound, marks fileMarks: GitFileMarks) -> some View {
        let root = listing?.path ?? path
        PageSection(
            found.paths.isEmpty
                ? String(localized: "No matching files") : String(localized: "\(found.paths.count) files"))
        ForEach(found.paths, id: \.self) { relative in
            let absolute = root + "/" + relative
            Button {
                if let openFile = project?.openFile {
                    openFile(absolute, nil)
                } else {
                    selectedEntry = FileDestination(path: absolute, directory: false)
                }
            } label: {
                FileMatchRow(path: relative, query: search, mark: fileMarks.mark(path: absolute, directory: false))
            }
            .buttonStyle(.plain)
        }
        if project != nil {
            Button {
                finding = true
            } label: {
                Label(String(localized: "Find in files"), lucideIcon: "search")
            }
            .buttonStyle(MobileCapsuleButtonStyle(size: .large))
            .padding(.horizontal, MobileSpacing.large)
            .padding(.top, MobileSpacing.medium)
            .pageListLoose()
            PageNote(
                text: root == project?.folder
                    ? String(localized: "The machine searches the names of every file in the project.")
                    : String(localized: "The machine searches the names of every file in \(title)."))
        }
    }

    @ViewBuilder private func folderRows(_ fileMarks: GitFileMarks) -> some View {
        ForEach(ordered, id: \.path) { entry in
            let directory = entry.kind == .directory
            let mark = fileMarks.mark(path: entry.path, directory: directory)
            Button {
                if !directory, let openFile = project?.openFile {
                    openFile(entry.path, nil)
                } else {
                    selectedEntry = FileDestination(path: entry.path, directory: directory)
                }
            } label: {
                FileRowLabel(entry: entry, mark: mark)
            }
            .buttonStyle(.plain)
            .background {
                if !directory && entry.path == project?.shownFile { MobileStyle.fill }
            }
            .contextMenu { if let project { entryMenu(entry, directory: directory, project: project) } }
        }
        if listing != nil && entries.isEmpty {
            PageNote(
                text: search.isEmpty ? String(localized: "Empty folder") : String(localized: "No matching files"))
        }
        if listing?.truncated == true {
            PageNote(text: String(localized: "This folder has more entries than the machine can list at once."))
        }
    }

    /// A long press on a file or a folder: open it, its changes, rename it, make something beside or in it, and the
    /// ways a project hands a file on.
    @ViewBuilder private func entryMenu(_ entry: FsEntry, directory: Bool, project: FilesProject) -> some View {
        let entryPath = entry.path
        Button(String(localized: "Open"), lucideIcon: "file") {
            if !directory, let openFile = project.openFile {
                openFile(entryPath, nil)
            } else {
                selectedEntry = FileDestination(path: entryPath, directory: directory)
            }
        }
        if !directory, let target = changeTarget(entryPath) {
            Button(String(localized: "Open changes"), lucideIcon: "file-diff") { diff = target }
        }
        Button(String(localized: "Rename…"), lucideIcon: "square-pen") { naming = .rename(entryPath) }
        Divider()
        let folder = directory ? entryPath : (entryPath as NSString).deletingLastPathComponent
        Button(String(localized: "New file…"), lucideIcon: "file-plus") { naming = .newFile(in: folder) }
        Button(String(localized: "New folder…"), lucideIcon: "folder-plus") { naming = .newFolder(in: folder) }
        Divider()
        if !directory {
            Button(String(localized: "Open as view"), lucideIcon: "app-window") {
                Task { await project.openAsView(entryPath) }
            }
            FileMentionMenu(project: project, path: entryPath, onMentioned: { note = $0 }) {
                Label(String(localized: "Mention in chat"), lucideIcon: "message-square")
            }
        }
        GitCopyItems(
            absolute: entryPath, relative: FilesMention.relative(folder: project.folder, path: entryPath) ?? entry.name,
            project: project)
        Divider()
        Button(String(localized: "Move to trash…"), lucideIcon: "trash", role: .destructive) { deleting = entryPath }
    }

    /// The diff of a changed file against what its repository last committed; nil for a file git sees no change in.
    private func changeTarget(_ path: String) -> GitDiffTarget? {
        guard let checkout = marks?.checkouts.first(where: { path.hasPrefix(($0.status?.root ?? $0.path) + "/") }),
            GitFileMarks(marks?.checkouts ?? []).mark(path: path, directory: false) != nil
        else { return nil }
        let root = checkout.status?.root ?? checkout.path
        return GitDiffTarget(cwd: root, path: String(path.dropFirst(root.count + 1)), staged: false, commit: nil)
    }

    /// The machine's search by name under this folder, once a person stops typing; a machine that refuses leaves
    /// the filter on the names of this folder alone.
    private func find() async {
        let query = search.trimmingCharacters(in: .whitespaces)
        guard project != nil, !query.isEmpty else {
            found = nil
            return
        }
        do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
        let cwd = listing?.path ?? path
        let answer = try? await client.request(
            .fsSearch, payload: .object(["cwd": .string(cwd), "query": .string(query), "limit": .number(50)])
        ).decoded(as: FsSearchResult.self)
        guard !Task.isCancelled else { return }
        found = answer.map { FilesFound(paths: $0.files, truncated: $0.truncated) }
    }

    private func load() async {
        await state.read(loaded: listing != nil) { stillTheLatest in
            let resolved = path == "~" ? try await MachinePath.startFolder(client: client) : path
            let result = try await client.request(
                .fsList, payload: .object(["path": .string(resolved), "depth": .number(1), "hidden": .bool(hidden)])
            ).decoded(as: FsListResult.self)
            try stillTheLatest()
            listing = result
        }
    }
}

struct FileContentPage: View {
    let client: any MachineRequesting
    let path: String
    var initialLine: Int? = nil
    /// The project the file is in, which adds the bar under it and editing; nil for a file of the machine's own.
    var project: FilesProject? = nil
    /// Whether this page is the file's own view, which then does not offer to open one.
    var isView = false
    /// The project's name, which a view of the file names ahead of its folder.
    var projectName: String? = nil
    @State private var state = RemotePageState()
    @State private var file: FsReadResult?
    @State private var edit = FileEditModel()
    @State private var changes = FileChangeMarksModel()
    @State private var deleting: String?
    @State private var note: String?
    @State private var diff: GitDiffTarget?
    @Environment(\.dismiss) private var dismiss
    @State private var shown = FileShown()
    @State private var pdfPage = 1
    // The player's asset holds its loader weakly, so the page keeps it.
    @State private var media: MachineMediaLoader?
    @State private var player: AVPlayer?
    @State private var audio: FileAudioInfo?
    // The version of the file the player plays, as mtime and size.
    @State private var playerKey: String?
    @State private var mediaProblem: String?
    @State private var fullScreen = false
    @State private var showSource = false
    var body: some View {
        ScrollViewReader { reader in
            Group {
                if edit.editing {
                    editor
                } else if isHTML, !showSource, initialLine == nil, let value = file,
                    value.isText
                {
                    underStatus {
                        MobileScrollViewport { insets in
                            HTMLFilePreview(html: value.text, viewportInsets: insets)
                        }
                    }
                } else if let value = file, isMedia(value) {
                    underStatus { mediaContents(value) }
                        .task(id: versionKey(value)) {
                            await startPlayer(for: versionKey(value), audio: value.mime.hasPrefix("audio/"))
                        }
                } else if let value = file, let image = shown.image {
                    underStatus {
                        FileImageView(image: image.image, name: name)
                        FileFooter(items: [
                            "\(image.pixelWidth) × \(image.pixelHeight)", mobileByteCount(value.size),
                            value.mime,
                        ])
                    }
                } else if let value = file, let pdf = shown.pdf {
                    underStatus {
                        FilePDFView(document: pdf, page: $pdfPage)
                        FileFooter(items: [
                            String(
                                localized:
                                    "Page \(Format.number(Double(pdfPage))) of \(Format.number(Double(pdf.pageCount)))"),
                            mobileByteCount(value.size), value.mime,
                        ])
                    }
                } else if let value = file, let model = shown.model {
                    underStatus {
                        FileModelView(model: model, name: name) {
                            shown.model = nil
                            shown.unreadable = String(localized: "This model cannot be opened.")
                        }
                        .id(versionKey(value))
                        FileFooter(items: [mobileByteCount(value.size), value.mime])
                    }
                } else if let value = file, value.isBinary, shown.svg == nil {
                    underStatus {
                        FileFallbackView(
                            client: client, path: path, mime: value.mime, size: value.size,
                            reason: shown.unreadable ?? unsupportedReason(value))
                    }
                } else {
                    fileContents
                }
            }
            .modifier(MobilePageSurface())
            .navigationTitle(name)
            .modifier(PhoneSubtitle(text: subtitle))
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden(edit.editing)
            .interactiveDismissDisabled(edit.editing && edit.changed)
            .toolbar {
                if edit.editing {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { edit.cancel() }.disabled(edit.saving)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Button(String(localized: "Copy my edits"), lucideIcon: "copy") {
                                UIPasteboard.general.string = edit.text
                            }
                        } label: {
                            Label(String(localized: "File actions"), lucideIcon: "ellipsis")
                        }
                    }
                } else if let project {
                    ToolbarItem(placement: .topBarTrailing) { fileMenu(project) }
                }
            }
            .modifier(FileBar(show: project != nil && file != nil, note: note) { actionBar })
            .navigationDestination(item: $diff) { target in
                GitDiffPage(client: client, target: target, project: project)
            }
            .modifier(FileDeleteConfirmation(client: client, path: $deleting) { dismiss() })
            .task(id: file.map(versionKey)) {
                guard project != nil, file != nil else { return }
                await changes.load(client: client, path: path)
            }
            .task(id: path) {
                let style = MachinePath(inferring: path)
                let parent = style.parent(path)
                await RemotePageLifecycle.run(
                    client: client, events: [.fsChanged],
                    matches: RemotePageLifecycle.typed(FsChangedEvent.self) { style.isBelow(parent, root: $0.root) },
                    watch: { fsWatch(path: parent) }, load: load)
            }
            // Only a pause, and not on the way into full screen: the page comes back without reading the file again.
            .onDisappear { if !fullScreen { player?.pause() } }
            .onChange(of: file) { _, _ in
                if let initialLine { reader.scrollTo(initialLine, anchor: .center) }
            }
        }
    }
    private var name: String { MachinePath(inferring: path).name(path) }
    private var fileExtension: String { MachinePath(inferring: path).fileExtension(path) }
    private var isHTML: Bool { ["html", "htm"].contains(fileExtension) }
    private var isMarkdown: Bool { ["md", "markdown"].contains(fileExtension) }

    private func underStatus(@ViewBuilder _ content: () -> some View) -> some View {
        VStack(spacing: 0) {
            RemotePageStatus(state: state) { Task { await load() } }
            content()
        }
    }

    private var fileContents: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                RemotePageStatus(state: state) { Task { await load() } }
                if let value = file {
                    if value.isText {
                        if isMarkdown && !showSource && initialLine == nil {
                            MarkdownMessage(text: value.text).frame(maxWidth: .infinity, alignment: .leading)
                        } else if initialLine != nil || !changes.isEmpty {
                            FileLinesView(
                                text: value.text, language: value.language,
                                changes: changes, highlight: initialLine)
                        } else {
                            CodeMessage(
                                text: value.text,
                                language: FileKinds.highlightLanguage(value.language))
                        }
                    } else if let svg = shown.svg {
                        SafeSVGPreview(data: svg).frame(minHeight: 360)
                    } else if value.isTooLarge {
                        ContentUnavailableView(
                            String(localized: "File too large"), lucideIcon: "file-text",
                            description: Text(
                                "This text file is \(mobileByteCount(value.size)). Open it on the machine."
                            ))
                    }
                }
            }.padding()
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 0) {
            if edit.stale {
                PageBanner(
                    icon: "triangle-alert",
                    title: String(localized: "This file changed on the machine while you had unsaved changes."),
                    warning: true
                ) {
                    HStack(spacing: MobileSpacing.small) {
                        if let target = changes.diff {
                            Button(String(localized: "Review changes")) { diff = target }
                        }
                        Button(String(localized: "Reload")) {
                            edit.cancel()
                            Task { await load() }
                        }
                        Button(String(localized: "Overwrite")) {
                            Task { await save(overwrite: true) }
                        }
                        .disabled(edit.saving)
                    }
                }
                .padding(.top, MobileSpacing.xSmall)
            }
            if let problem = edit.problem, !edit.stale {
                Label(problem, lucideIcon: "triangle-alert").font(.caption).foregroundStyle(MobileStyle.statusError)
                    .padding()
            }
            if edit.saving {
                HStack(spacing: 10) {
                    Spinner(size: 14, label: String(localized: "Saving")).foregroundStyle(MobileStyle.statusRunning)
                    Text("Saving").font(.caption).foregroundStyle(MobileStyle.muted)
                }.padding(.horizontal).padding(.top, 8)
            }
            TextEditor(text: $edit.text)
                .disabled(edit.saving)
                .font(.system(.footnote, design: .monospaced))
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .scrollContentBackground(.hidden)
                .padding(.horizontal, 12)
        }
    }

    private var canEdit: Bool {
        file?.isText == true && !(isHTML && !showSource && initialLine == nil)
    }

    private func fileMenu(_ project: FilesProject) -> some View {
        Menu {
            if canEdit, let value = file {
                Button(String(localized: "Edit"), lucideIcon: "square-pen") {
                    edit.begin(text: value.text, mtime: value.mtime ?? 0)
                }
            }
            if !isView {
                Button(String(localized: "Open as view"), lucideIcon: "app-window") {
                    Task { await project.openAsView(path) }
                }
            }
            FileMentionMenu(project: project, path: path, onMentioned: { note = $0 }) {
                Label(String(localized: "Mention in chat"), lucideIcon: "at-sign")
            }
            if let target = changes.diff {
                Button(String(localized: "Show changes"), lucideIcon: "file-diff") { diff = target }
            }
            if file?.isText == true {
                Button(String(localized: "Copy text"), lucideIcon: "clipboard-copy") {
                    UIPasteboard.general.string = file?.text
                }
            }
            GitCopyItems(
                absolute: path, relative: FilesMention.relative(folder: project.folder, path: path) ?? name,
                project: project)
            Divider()
            Button(String(localized: "Move to trash…"), lucideIcon: "trash", role: .destructive) { deleting = path }
        } label: {
            Label(String(localized: "File actions"), lucideIcon: "ellipsis")
        }
    }

    /// The folder in the project and the file's git letter, or that it has edits not saved yet.
    private var subtitle: String? {
        guard let project else { return nil }
        let folder = FilesMention.relative(folder: project.folder, path: MachinePath(inferring: path).parent(path))
        let state: String? =
            edit.editing && edit.changed
            ? String(localized: "edited", comment: "A file with changes not saved yet")
            : changes.untracked ? "A" : changes.diff != nil ? "M" : nil
        let parts = [projectName, folder, state].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Changes and Source while reading, as the design floats them; Mention in chat and Save while editing.
    @ViewBuilder private var actionBar: some View {
        if let project {
            if edit.editing {
                FileMentionMenu(project: project, path: path, onMentioned: { note = $0 }) {
                    Label(String(localized: "Mention in chat"), lucideIcon: "at-sign")
                }
                Spacer(minLength: 0)
                Button {
                    Task { await save() }
                } label: {
                    Label(String(localized: "Save"), lucideIcon: "check")
                }
                .disabled(edit.saving || !edit.changed)
            } else {
                // A file as a view of its own is read to talk about, so its bar starts with that.
                if isView {
                    FileMentionMenu(project: project, path: path, onMentioned: { note = $0 }) {
                        Label(String(localized: "Mention in chat"), lucideIcon: "at-sign")
                    }
                }
                if let target = changes.diff {
                    Button {
                        diff = target
                    } label: {
                        Label(String(localized: "Changes"), lucideIcon: "file-diff")
                    }
                }
                Spacer(minLength: 0)
                if initialLine == nil, isHTML || isMarkdown {
                    Button {
                        showSource.toggle()
                    } label: {
                        Label(
                            showSource ? String(localized: "Preview") : String(localized: "Source"),
                            lucideIcon: showSource ? "eye" : "code")
                    }
                } else if canEdit, let value = file {
                    Button {
                        edit.begin(text: value.text, mtime: value.mtime ?? 0)
                    } label: {
                        Label(String(localized: "Edit"), lucideIcon: "square-pen")
                    }
                }
            }
        }
    }

    private func save(overwrite: Bool = false) async {
        if await edit.save(client: client, path: path, overwrite: overwrite) {
            note = String(localized: "Saved.")
            await load()
        }
    }

    private func isMedia(_ value: FsReadResult) -> Bool {
        let mime = value.mime
        return value.isBinary && (mime.hasPrefix("video/") || mime.hasPrefix("audio/"))
    }

    private func unsupportedReason(_ value: FsReadResult) -> String {
        if !FileKinds.machineServes(mime: value.mime) {
            return String(localized: "The machine only sends images, video, sound and PDFs to this app.")
        }
        if !FileKinds.fitsInMemory(size: value.size) {
            return String(localized: "This app opens files up to \(mobileByteCount(WireConstants.bytesReadMaxBytes)).")
        }
        return String(localized: "This app has no preview for this file.")
    }

    @ViewBuilder private func mediaContents(_ value: FsReadResult) -> some View {
        if let player {
            if let audio {
                FileAudioPlayer(player: player, name: name, info: audio)
                FileFooter(items: [mobileByteCount(value.size), value.mime])
            } else {
                FilePlayerView(player: player, fullScreen: $fullScreen)
            }
        } else if let mediaProblem {
            FileFallbackView(
                client: client, path: path, mime: value.mime, size: value.size,
                reason: mediaProblem)
        } else {
            MobileLoadingRow(String(localized: "Loading")).frame(maxHeight: .infinity)
        }
    }

    private func versionKey(_ value: FsReadResult) -> String {
        "\(value.mtime ?? 0)-\(value.size)"
    }

    /// In the ranges the player asks for, so it starts at once and a file of any size plays. The asset is loaded
    /// before AVKit sees it: given one still loading, AVKit left its play button without effect.
    private func startPlayer(for key: String, audio isAudio: Bool) async {
        guard key != playerKey else { return }
        cleanMedia()
        playerKey = key
        let loader = MachineMediaLoader(client: client, path: path)
        media = loader
        let asset = loader.asset()
        do {
            let (playable, duration) = try await asset.load(.isPlayable, .duration)
            guard playerKey == key else { return }
            if playable {
                if isAudio {
                    let info = await FileAudioInfo.load(from: asset, duration: duration)
                    guard playerKey == key else { return }
                    audio = info
                }
                // Sound through the silent switch, as a video or a song does anywhere else on the phone. While Voice
                // holds the audio the file plays in its session, since playback alone would turn its microphone off.
                if AudioSessionController.shared.owner == nil {
                    try? AVAudioSession.sharedInstance()
                        .setCategory(.playback, mode: isAudio ? .default : .moviePlayback)
                }
                player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
            } else {
                mediaProblem = String(localized: "This device cannot play this file.")
            }
        } catch {
            guard playerKey == key else { return }
            if Task.isCancelled {
                // The page went before the file loaded; it starts over when the page is back.
                cleanMedia()
            } else {
                mediaProblem = (loader.failure ?? error).localizedDescription
            }
        }
    }

    private func cleanMedia() {
        player?.pause()
        player = nil
        media?.cancel()
        media = nil
        playerKey = nil
        mediaProblem = nil
        audio = nil
    }

    private func load() async {
        await state.read(loaded: file != nil) { stillTheLatest in
            let result = try await readFile()
            try stillTheLatest()
            file = result
        }
    }

    private func readFile() async throws -> FsReadResult {
        var result = try await client.request(.fsRead, payload: .object(["path": .string(path)]))
            .decoded(as: FsReadResult.self)
        // Text past one frame comes as bytes, up to what a phone draws; bytes that are not UTF-8 stay too large.
        if result.isTooLarge, result.size <= largeTextMaxBytes {
            let resource = try await client.readResource(.object(["kind": .string("file"), "path": .string(path)]))
            if let text = String(data: resource.data, encoding: .utf8) {
                result = .text(FsTextRead(text: text, size: result.size, mtime: result.mtime ?? 0))
            }
        }
        // A player starts with its page and keeps playing through a change elsewhere in the folder.
        if isMedia(result) { return result }
        let binary = result.isBinary
        let key = versionKey(result)
        if binary, key == shown.version { return result }
        // What is on screen stays until its successor is ready, so a reread never flashes the fallback.
        let next = FileShown()
        let mime = result.mime
        if binary, mime.hasPrefix("image/") || mime == "application/pdf", FileKinds.fitsInMemory(size: result.size) {
            let resource = try await client.readResource(.object(["kind": .string("file"), "path": .string(path)]))
            if mime == "image/svg+xml" {
                next.svg = resource.data
            } else if mime == "application/pdf" {
                next.pdf = PDFDocument(data: resource.data)
                if next.pdf == nil { next.unreadable = String(localized: "This PDF cannot be opened.") }
            } else {
                let data = resource.data
                next.image = await Task.detached(priority: .userInitiated) { FileImage.decode(data) }.value
                if next.image == nil {
                    next.unreadable = String(localized: "This device cannot show this picture.")
                }
            }
            try Task.checkCancellation()
        } else if binary, FileKinds.isModel(mime: mime), FileKinds.fitsInMemory(size: result.size) {
            let data = try await client.readResource(.object(["kind": .string("file"), "path": .string(path)])).data
            next.model = await FileModel.open(data, mime: mime)
            if next.model == nil { next.unreadable = String(localized: "This model cannot be opened.") }
            try Task.checkCancellation()
        }
        next.version = binary ? key : nil
        cleanMedia()
        shown.replace(with: next)
        pdfPage = 1
        return result
    }
}

extension FsReadResult {
    fileprivate var isText: Bool { if case .text = self { true } else { false } }
    fileprivate var isBinary: Bool { if case .binary = self { true } else { false } }
    fileprivate var isTooLarge: Bool { if case .tooLarge = self { true } else { false } }

    /// Empty for what is not text, as the views that draw text only ask after they know it is.
    fileprivate var text: String { if case .text(let read) = self { read.text } else { "" } }
    fileprivate var language: String? { if case .text(let read) = self { read.language } else { nil } }
    fileprivate var mime: String { if case .binary(let read) = self { read.mime } else { "" } }

    fileprivate var size: Double {
        switch self {
        case .text(let read): read.size
        case .binary(let read): read.size
        case .tooLarge(let read): read.size
        case .unchanged(let read): read.size
        }
    }

    var mtime: Double? {
        switch self {
        case .text(let read): read.mtime
        case .binary(let read): read.mtime
        case .tooLarge(let read): read.mtime
        case .unchanged(let read): read.mtime
        }
    }
}

private let largeTextMaxBytes: Double = 8 * 1024 * 1024

/// A file's tools floating at the bottom of its page, with the last thing they did above them.
private struct FileBar<Bar: View>: ViewModifier {
    let show: Bool
    var note: String?
    @ViewBuilder var bar: Bar

    func body(content: Content) -> some View {
        if show {
            content
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if let note {
                        Text(note).font(.caption).foregroundStyle(MobileStyle.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.horizontal, PageMetrics.margin)
                            .padding(.bottom, MobileSpacing.xSmall)
                    }
                }
                .pageBottomBar { bar }
        } else {
            content
        }
    }
}

func fsWatch(path: String) -> LiveWatch {
    .area(.fsWatch, payload: .object(["path": .string(path)]))
}

/// What a file page shows beside the read itself. Observable like `RemotePageState`, so a read and the picture it
/// brought land in one update: kept in `@State` fields instead, the page drew the fallback for a frame in between.
@MainActor @Observable private final class FileShown {
    var image: FileImage?
    var pdf: PDFDocument?
    var svg: Data?
    var model: FileModel?
    var unreadable: String?
    /// The version on screen, as mtime and size, so a change elsewhere in the folder does not read the file again.
    var version: String?

    func replace(with next: FileShown) {
        image = next.image
        pdf = next.pdf
        svg = next.svg
        model = next.model
        unreadable = next.unreadable
        version = next.version
    }
}

/// AVKit's own player, with full screen, AirPlay and the playback speed that SwiftUI's `VideoPlayer` leaves out.
private struct FilePlayerView: UIViewControllerRepresentable {
    let player: AVPlayer
    @Binding var fullScreen: Bool

    func makeCoordinator() -> Coordinator { Coordinator(fullScreen: $fullScreen) }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.delegate = context.coordinator
        // Picture in picture needs the audio background mode, which the app does not have.
        controller.allowsPictureInPicturePlayback = false
        return controller
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player { controller.player = player }
        context.coordinator.fullScreen = $fullScreen
    }

    @MainActor final class Coordinator: NSObject, @preconcurrency AVPlayerViewControllerDelegate {
        var fullScreen: Binding<Bool>
        init(fullScreen: Binding<Bool>) { self.fullScreen = fullScreen }

        func playerViewController(
            _ controller: AVPlayerViewController,
            willBeginFullScreenPresentationWithAnimationCoordinator coordinator:
                any UIViewControllerTransitionCoordinator
        ) {
            fullScreen.wrappedValue = true
        }

        func playerViewController(
            _ controller: AVPlayerViewController,
            willEndFullScreenPresentationWithAnimationCoordinator coordinator: any UIViewControllerTransitionCoordinator
        ) {
            coordinator.animate(alongsideTransition: nil) { context in
                if !context.isCancelled { self.fullScreen.wrappedValue = false }
            }
        }
    }
}

private struct HTMLFilePreview: UIViewRepresentable {
    let html: String
    let viewportInsets: UIEdgeInsets

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // File previews share neither browser cookies nor a bridge to the machine.
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.scrollView.contentInsetAdjustmentBehavior = .never
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        view.scrollView.contentInset = viewportInsets
        view.scrollView.scrollIndicatorInsets = viewportInsets
        guard context.coordinator.loadedHTML != html else { return }
        context.coordinator.loadedHTML = html
        view.loadHTMLString(html, baseURL: nil)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
    }

    final class Coordinator {
        var loadedHTML: String?
    }
}

private struct SafeSVGPreview: UIViewRepresentable {
    let data: Data

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.websiteDataStore = .nonPersistent()
        return WKWebView(frame: .zero, configuration: config)
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        guard context.coordinator.loaded != data else { return }
        context.coordinator.loaded = data
        // SVG is an image inside an isolated document; links and embedded scripts cannot run.
        let base64 = data.base64EncodedString()
        view.loadHTMLString(
            "<meta name='viewport' content='width=device-width,initial-scale=1'><meta http-equiv='Content-Security-Policy' content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'\"><style>body{margin:0}img{width:100%;height:auto}</style><img alt='File preview' src='data:image/svg+xml;base64,\(base64)'>",
            baseURL: nil)
    }

    final class Coordinator {
        var loaded: Data?
    }
}
