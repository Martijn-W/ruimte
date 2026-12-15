import PhotosUI
import RuimtePulsar
import SwiftUI

enum ViewSettings {
    /// An address as a person types it, with `https://` when it names no scheme, or `http://` for a loopback host as
    /// the desktop reads it, since a dev server serves plain http; nil for anything that is no web address.
    static func address(_ typed: String) -> String? {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let loopback =
            URL(string: "http://" + text)?.host(percentEncoded: false).map { BrowserLoopback.isLoopback(host: $0) }
            ?? false
        let full = text.contains("://") ? text : (loopback ? "http://" : "https://") + text
        guard let url = URL(string: full), ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil
        else { return nil }
        return full
    }

    /// The view with a new name and, for a browser, a new address. An empty name leaves the name as it was, since
    /// half a name is not a name.
    static func applying(name: String, address: String?, to view: JSONValue) -> JSONValue {
        var changed = view
        let typed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty && typed != view.text("name") {
            changed = changed.setting("name", .string(typed)).setting("titleSource", .string("user"))
        }
        if view.text("kind") == "browser", let address {
            changed = changed.setting("url", .string(address))
            // A browser nobody named takes the name of what it shows, cut as the desktop cuts the title of its page.
            if changed.text("titleSource") != "user" {
                changed = changed.setting("name", .string(NodeTitle.derive(address) ?? address))
            }
        }
        return changed
    }

    /// The view with a symbol picked, or none for the glyph of its kind. Either is the last thing a person did, so the
    /// image goes in the same change, as the desktop's `withViewIcon` takes it away.
    static func choosing(symbol: String?, on view: JSONValue) -> JSONValue {
        let icon = symbol.map { JSONValue.object(["kind": .string("lucide"), "value": .string($0)]) }
        return view.setting("icon", icon).setting("iconImage", nil)
    }

    /// Whether a view offers an image: a view the list shows a mark for, on a machine that takes one.
    static func offersImage(_ item: ProjectItem, machineTakesImages: Bool) -> Bool {
        machineTakesImages && item.isView && !item.isDivider && item.kind != "unknown"
    }
}

/// Choose an image for a view, or take it away so the symbol it kept shows again. Both ways to a view's mark (its
/// settings and its icon menu) show these same controls.
struct ViewImageControls: View {
    let workspace: MobileWorkspace
    let viewID: String
    @State private var photo: PhotosPickerItem?
    @State private var busy = false
    @State private var problem: String?

    private var current: ProjectItem? { workspace.items.first { $0.id == viewID } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 16) {
                PhotosPicker("Choose an image…", selection: $photo, matching: .images)
                if current?.image != nil {
                    Button("Remove image", role: .destructive) {
                        Task { await set(.null) }
                    }
                }
                if busy { ProgressView() }
            }
            // In a form row each control keeps its own tap, rather than the row firing both.
            .buttonStyle(.borderless)
            .disabled(busy)
            if let problem { Text(problem).font(.footnote).foregroundStyle(MobileStyle.statusError) }
        }
        .onChange(of: photo) { _, item in
            guard let item else { return }
            Task { await upload(item) }
        }
    }

    private func upload(_ item: PhotosPickerItem) async {
        photo = nil
        guard let data = try? await item.loadTransferable(type: Data.self),
            let image = ProjectSettingsLogic.iconImage(data)
        else {
            problem = String(localized: "Could not use this image. Pick a smaller one.")
            return
        }
        await set(.object(["mime": .string(image.mime), "base64": .string(image.base64)]))
    }

    private func set(_ image: JSONValue) async {
        busy = true
        defer { busy = false }
        if await workspace.setViewImage(viewID, image: image) {
            problem = nil
        } else {
            // Shown here beside the controls, so the sheet does not say it twice.
            problem = workspace.problem
            workspace.problem = nil
        }
    }
}

struct ViewSettingsSheet: View {
    let workspace: MobileWorkspace
    let item: ProjectItem
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var address: String
    @State private var saving = false

    init(workspace: MobileWorkspace, item: ProjectItem) {
        self.workspace = workspace
        self.item = item
        _name = State(initialValue: item.name)
        _address = State(initialValue: item.url ?? "")
    }

    private var current: ProjectItem { workspace.items.first { $0.id == item.id } ?? item }
    private var isBrowser: Bool { item.kind == "browser" }
    private var offersImage: Bool { ViewSettings.offersImage(item, machineTakesImages: workspace.takesViewImages) }
    private var addressProblem: Bool { isBrowser && !address.isEmpty && ViewSettings.address(address) == nil }

    var body: some View {
        NavigationStack {
            MobileForm {
                Section {
                    TextField("Name", text: $name).submitLabel(.done).onSubmit { save() }
                } footer: {
                    Text("Leave it as it is to keep the name a session gives it.")
                }
                if isBrowser {
                    Section {
                        TextField("https://", text: $address)
                            .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .submitLabel(.done).onSubmit { save() }
                    } header: {
                        MobileSectionTitle("Address")
                    } footer: {
                        if addressProblem { Text("Enter an HTTP or HTTPS address.") }
                    }
                }
                if item.kind == "file" {
                    MobileSection("File") {
                        Text(item.path ?? "").font(.callout.monospaced()).foregroundStyle(MobileStyle.muted)
                            .textSelection(.enabled)
                    }
                }
                Section {
                    if offersImage { ViewImageControls(workspace: workspace, viewID: item.id) }
                    NavigationLink {
                        IconChoiceGrid(
                            selected: current.icon, resetTitle: String(localized: "Use default icon")
                        ) { name in
                            Task { await workspace.updateView(item.id) { ViewSettings.choosing(symbol: name, on: $0) } }
                        }
                        .navigationTitle("Icon").navigationBarTitleDisplayMode(.inline)
                    } label: {
                        HStack {
                            Text("Icon")
                            Spacer()
                            WorkspaceViewIcon(item: current, size: 16).foregroundStyle(MobileStyle.muted)
                        }
                    }
                }
                if let problem = workspace.problem { Text(problem).foregroundStyle(MobileStyle.statusError) }
            }
            .disabled(saving)
            .navigationTitle("View settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .confirm) { save() }.disabled(addressProblem)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .environment(\.viewArtworkSource, workspace.artworkSource)
    }

    private func save() {
        guard !addressProblem else { return }
        saving = true
        Task {
            defer { saving = false }
            let address = ViewSettings.address(address)
            await workspace.updateView(item.id) { ViewSettings.applying(name: name, address: address, to: $0) }
            if workspace.problem == nil { dismiss() }
        }
    }
}
