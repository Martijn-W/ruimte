import SwiftUI

/// The desktop's About: the light app icon in its eclipse, the version, the links of the desktop's about section, the
/// licenses of what the app is built with.
struct AboutPage: View {
    @State private var eclipseAnchor: CGFloat?
    @State private var eclipseInteraction = EclipseInteraction()
    @State private var licenses = false

    var body: some View {
        List {
            Group {
                VStack(spacing: 2) {
                    AppIconImage(size: 80).eclipseAnchor($eclipseAnchor)
                    Text("Ruimte").font(.title3.weight(.bold)).padding(.top, 12)
                    Text(verbatim: "\(AppVersion.marketing) (\(AppVersion.build))")
                        .font(.subheadline).monospacedDigit().foregroundStyle(MobileStyle.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 30)
                .padding(.bottom, 20)
                .accessibilityElement(children: .combine)
                .pageListLoose()
                PageGroup {
                    link(String(localized: "Privacy"), icon: "file-text", url: "https://ruimte.app/privacy")
                    Button {
                        licenses = true
                    } label: {
                        row(String(localized: "Licenses"), icon: "scale")
                    }
                    .buttonStyle(.plain)
                    link(
                        String(localized: "Send feedback"), icon: "message-circle",
                        url: "https://github.com/basmilius/ruimte/issues/new")
                    link("ruimte.app", icon: "globe", url: "https://ruimte.app")
                    link(
                        String(localized: "Source on GitHub"), icon: "git-branch",
                        url: "https://github.com/basmilius/ruimte")
                }
                PageNote(
                    text: String(localized: "Projects and sessions stay on your machines. This app connects to them."))
            }
            .pageListRows()
        }
        .listStyle(.plain)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        .background {
            // Behind the form rather than in its first row, so the sky runs under the bar to the top of the screen.
            ZStack {
                MobileStyle.canvas
                Eclipse(scene: .about, anchor: eclipseAnchor, interaction: eclipseInteraction)
            }
            .ignoresSafeArea()
        }
        .eclipseTouch(eclipseInteraction)
        .foregroundStyle(MobileStyle.text)
        .navigationTitle("About")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(isPresented: $licenses) { LicensesPage() }
    }

    private func link(_ title: String, icon: String, url: String) -> some View {
        Link(destination: URL(string: url)!) { row(title, icon: icon) }.buttonStyle(.plain)
    }

    private func row(_ title: String, icon: String) -> some View {
        PageRow(title: title) {
            PageGlyph(icon: icon)
        } trailing: {
            PageChevron()
        }
    }
}

/// The licenses of the packages and scripts the app ships, from the text files in its bundle.
struct LicensesPage: View {
    private static let files = [
        ("Lucide-LICENSE", String(localized: "Lucide icons")),
        ("react-bits-license", "React Bits Galaxy"),
        ("package-licenses", String(localized: "Packages")),
        ("document-renderer-licenses", String(localized: "Drawing and diagram renderer")),
        ("pele-license", String(localized: "Mermaid diagrams")),
        ("model-viewer-licenses", String(localized: "3D model viewer")),
    ]

    var body: some View {
        MobileForm {
            ForEach(Self.files, id: \.0) { file, title in
                NavigationLink(title) {
                    LicenseText(title: title, text: Self.text(file))
                }
            }
        }
        .navigationTitle("Licenses")
        .navigationBarTitleDisplayMode(.inline)
    }

    private static func text(_ name: String) -> String {
        Bundle.main.url(forResource: name, withExtension: "txt").flatMap {
            try? String(contentsOf: $0, encoding: .utf8)
        }
            ?? String(localized: "This license text is missing from the app.")
    }
}

private struct LicenseText: View {
    let title: String
    let text: String

    var body: some View {
        ScrollView {
            Text(text)
                .font(.caption.monospaced())
                .foregroundStyle(MobileStyle.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
        }
        .modifier(MobilePageSurface())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
    }
}
