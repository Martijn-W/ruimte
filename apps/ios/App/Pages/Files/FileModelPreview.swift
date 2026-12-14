import SwiftUI

/// A model as its page draws it: ModelIO's scene of a USDZ or an STL, or the bytes of a binary glTF for the web viewer.
enum FileModel {
    case scene(UiModelScene)
    case page(Data)

    /// Nil for bytes that hold no model ModelIO can read.
    static func open(_ data: Data, mime: String) async -> Self? {
        if mime == UiModelWebView.mime { return .page(data) }
        let scene = await Task.detached(priority: .userInitiated) {
            UiModelFormat.of(data).flatMap { UiModelScene.open(data, format: $0) }
        }.value
        return scene.map { .scene($0) }
    }
}

/// A 3D model on a file's page, turned and zoomed by hand, with the way back to how it opened.
struct FileModelView: View {
    let model: FileModel
    let name: String
    /// A glTF the web viewer could not draw after all.
    let failed: () -> Void
    @Environment(\.colorScheme) private var colorScheme
    @State private var resets = 0
    @State private var drawn = false
    @State private var animated = false
    @State private var playing = false

    var body: some View {
        Group {
            switch model {
            case .scene(let scene):
                UiSceneView(model: scene, label: name, dark: colorScheme == .dark, resets: resets)
                    .overlay(alignment: .topTrailing) { UiModelTools(iconSize: 16) { resets += 1 }.padding(4) }
            case .page(let data):
                UiModelWebView(
                    model: data, label: name, dark: colorScheme == .dark, resets: resets, playing: playing
                ) { report in
                    switch report {
                    case .ready(let moves):
                        drawn = true
                        animated = moves
                    case .failed:
                        failed()
                    }
                }
                .overlay { if !drawn { Spinner(size: 16).foregroundStyle(MobileStyle.faint) } }
                .overlay(alignment: .topTrailing) {
                    if drawn {
                        UiModelTools(iconSize: 16, playing: animated ? $playing : nil) { resets += 1 }.padding(4)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
