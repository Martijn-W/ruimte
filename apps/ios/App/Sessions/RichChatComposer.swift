import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct RichChatComposer: UIViewRepresentable {
    @Binding var text: String
    @Binding var selection: NSRange
    let mentions: [String]
    let skills: [String]
    var references: [ChatDraftReference] = []
    @Binding var focused: Bool
    var placeholder = String(localized: "Message the agent…")
    var maximumHeight: CGFloat = 144
    var importItems: (([NSItemProvider]) -> Void)?
    var pasteLongText: ((String) -> Void)?
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorScheme) private var colorScheme

    func makeUIView(context: Context) -> ComposerTextView {
        let storage = NSTextStorage()
        let layout = ComposerLayoutManager()
        let container = NSTextContainer(size: .zero)
        container.widthTracksTextView = true
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        let view = ComposerTextView(frame: .zero, textContainer: container)
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.keyboardDismissMode = .interactive
        view.inputAccessoryView = ComposerKeyboardEdge()
        view.alwaysBounceVertical = false
        view.contentInsetAdjustmentBehavior = .never
        view.delegate = context.coordinator
        view.accessibilityLabel = String(localized: "Message the agent")
        view.accessibilityIdentifier = "chat.composer"
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateUIView(_ view: ComposerTextView, context: Context) {
        context.coordinator.parent = self
        view.importItems = importItems
        view.pasteLongText = pasteLongText
        if view.placeholder.text != placeholder { view.placeholder.text = placeholder }
        context.coordinator.updating = true
        defer { context.coordinator.updating = false }
        if view.isEditable != isEnabled { view.isEditable = isEnabled }
        view.tintColor = .label
        // Replacing marked text interrupts composition for Chinese, Japanese and dictation.
        if view.markedTextRange == nil {
            if view.text != text {
                if let range = view.textRange(from: view.beginningOfDocument, to: view.endOfDocument) {
                    view.replace(range, withText: text)
                }
            }
            context.coordinator.decorate(view)
            let length = (view.text as NSString).length
            let location = min(selection.location, length)
            let desired = NSRange(location: location, length: min(selection.length, length - location))
            if view.selectedRange != desired { view.selectedRange = desired }
        }
        if focused && isEnabled && !view.isFirstResponder {
            view.becomeFirstResponder()
        } else if !focused && view.isFirstResponder {
            view.resignFirstResponder()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ComposerTextView, context: Context) -> CGSize? {
        guard let width = proposal.width else { return nil }
        let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: uiView.traitCollection)
        let measured = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let height = ceil(min(max(measured, font.lineHeight), max(font.lineHeight, maximumHeight)))
        uiView.isScrollEnabled = measured > height + 1
        return CGSize(width: width, height: height)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: RichChatComposer
        var updating = false
        private var lastStyle: String?

        init(_ parent: RichChatComposer) { self.parent = parent }

        func textViewDidChange(_ textView: UITextView) {
            guard !updating, let view = textView as? ComposerTextView else { return }
            parent.text = view.text
            parent.selection = view.selectedRange
            if view.markedTextRange == nil { decorate(view) }
            view.invalidateIntrinsicContentSize()
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !updating else { return }
            parent.selection = textView.selectedRange
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !updating { parent.focused = true }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if !updating { parent.focused = false }
        }

        func decorate(_ view: ComposerTextView) {
            let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: view.traitCollection)
            view.placeholder.font = font
            view.placeholder.isHidden = !view.text.isEmpty
            let signature =
                "\(view.text ?? "")\u{0}\(parent.mentions)\(parent.skills)\(parent.references)\(font.pointSize)\(parent.colorScheme)"
            guard signature != lastStyle else { return }
            lastStyle = signature
            let selected = view.selectedRange
            let offset = view.contentOffset
            let attributes = ChatDraftStyle.attributed(
                view.text, font: font, mentions: parent.mentions, skills: parent.skills,
                references: parent.references)
            let wasUpdating = updating
            updating = true
            defer { updating = wasUpdating }
            // Attribute-only edits retain UIKit's text undo, selection and raw wire representation.
            view.textStorage.beginEditing()
            view.textStorage.setAttributes(
                [.font: font, .foregroundColor: MobileStyle.textColor],
                range: NSRange(location: 0, length: view.textStorage.length))
            attributes.enumerateAttributes(in: NSRange(location: 0, length: attributes.length)) { values, range, _ in
                view.textStorage.addAttributes(values, range: range)
            }
            view.textStorage.endEditing()
            view.typingAttributes = [.font: font, .foregroundColor: MobileStyle.textColor]
            view.selectedRange = selected
            view.setContentOffset(offset, animated: false)
        }
    }
}

/// The composer's input accessory view, without a height: the keyboard carries it on its top edge, also while a
/// finger drags the keyboard away. A chat's keyboard layout guide can stay at the bottom under a keyboard, so the
/// timeline reads a dragged keyboard's place here.
final class ComposerKeyboardEdge: UIView {
    /// The one the keyboard carries, which is that of the composer being typed in.
    private(set) static weak var onKeyboard: ComposerKeyboardEdge?

    init() {
        super.init(frame: .zero)
        autoresizingMask = .flexibleWidth
        isUserInteractionEnabled = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            Self.onKeyboard = self
        } else if Self.onKeyboard === self {
            Self.onKeyboard = nil
        }
    }
}

final class ComposerTextView: UITextView {
    let placeholder = UILabel()
    var importItems: (([NSItemProvider]) -> Void)?
    var pasteLongText: ((String) -> Void)?

    // A text view only offers Paste for text it can insert itself, so an image on the pasteboard needs a yes here.
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), importItems != nil, UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        let providers = UIPasteboard.general.itemProviders
        if let importItems, providers.contains(where: { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) })
        {
            importItems(providers)
        } else if let pasteLongText, let text = UIPasteboard.general.string,
            text.utf8.count >= ChatDraftLimits.pasteBytes
        {
            pasteLongText(text)
        } else {
            super.paste(sender)
        }
    }

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholder.textColor = .placeholderText
        placeholder.isUserInteractionEnabled = false
        placeholder.isAccessibilityElement = false
        addSubview(placeholder)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        placeholder.frame = CGRect(x: 0, y: 0, width: bounds.width, height: placeholder.font.lineHeight)
    }
}

private final class ComposerLayoutManager: NSLayoutManager {
    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage else { return }
        let characters = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        storage.enumerateAttribute(ChatDraftStyle.badge, in: characters) { value, range, _ in
            guard let color = value as? UIColor else { return }
            let glyphs = self.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            self.enumerateLineFragments(forGlyphRange: glyphs) { _, _, container, line, _ in
                let intersection = NSIntersectionRange(glyphs, line)
                var bounds = self.boundingRect(forGlyphRange: intersection, in: container)
                bounds = bounds.offsetBy(dx: origin.x, dy: origin.y).insetBy(dx: 0, dy: -1)
                color.setFill()
                let path = UIBezierPath(roundedRect: bounds, cornerRadius: 5)
                path.fill()
                if let border = storage.attribute(ChatDraftStyle.badgeBorder, at: range.location, effectiveRange: nil)
                    as? UIColor
                {
                    border.setStroke()
                    let edge = UIBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), cornerRadius: 4.5)
                    edge.lineWidth = 1
                    edge.stroke()
                }
            }
        }
        // Over the sigil, which the attributes leave transparent, as the thread draws the mark of a skill in its place.
        storage.enumerateAttribute(ChatDraftStyle.ruimteMark, in: characters) { value, range, _ in
            guard let side = value as? CGFloat, let mark = UIImage(named: "RuimteMark") else { return }
            let glyphs = self.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            guard let container = self.textContainer(forGlyphAt: glyphs.location, effectiveRange: nil) else { return }
            let sigil = self.boundingRect(forGlyphRange: glyphs, in: container).offsetBy(dx: origin.x, dy: origin.y)
            let frame = CGRect(x: sigil.minX + 2, y: sigil.midY - side / 2, width: side, height: side)
            mark.withTintColor(MobileStyle.textColor, renderingMode: .alwaysOriginal).draw(in: frame)
        }
    }
}

private enum ChatDraftStyle {
    static let badge = NSAttributedString.Key("RuimteComposerBadge")
    static let badgeBorder = NSAttributedString.Key("RuimteComposerBadgeBorder")
    /// The side of Ruimte's mark drawn over the sigil of a skill Ruimte ships.
    static let ruimteMark = NSAttributedString.Key("RuimteComposerMark")

    static func attributed(
        _ text: String, font: UIFont, mentions: [String], skills: [String], references: [ChatDraftReference]
    ) -> NSAttributedString {
        let result = NSMutableAttributedString(
            string: text, attributes: [.font: font, .foregroundColor: MobileStyle.textColor])
        // Full-document Markdown matching competes with typing on pasted logs; keep those in plain text.
        guard text.utf16.count <= 32_000 else { return result }
        let code = ChatDraftSyntax.codeRanges(in: text)
        func apply(_ pattern: String, _ values: [NSAttributedString.Key: Any]) {
            for match in ChatDraftSyntax.matches(pattern, in: text)
            where !code.contains(where: { NSIntersectionRange($0, match.range).length > 0 }) {
                result.addAttributes(values, range: match.range)
            }
        }
        func weight(_ traits: UIFontDescriptor.SymbolicTraits) -> UIFont {
            UIFont(
                descriptor: font.fontDescriptor.withSymbolicTraits(traits) ?? font.fontDescriptor, size: font.pointSize)
        }
        apply(#"(?m)^#{1,6} .+$"#, [.font: weight(.traitBold)])
        apply(#"\*\*[^*\n]+\*\*|__[^_\n]+__"#, [.font: weight(.traitBold)])
        apply(#"(?<!\*)\*[^*\n]+\*(?!\*)|(?<![\w_])_[^_\n]+_(?![\w_])"#, [.font: weight(.traitItalic)])
        apply(#"~~[^~\n]+~~"#, [.strikethroughStyle: NSUnderlineStyle.single.rawValue])
        apply(#"\[[^\]\n]+\]\([^\s)]+\)"#, [.underlineStyle: NSUnderlineStyle.single.rawValue])
        apply(#"(?m)^\s*(?:>\s|[-+*]\s|\d+\.\s)"#, [.foregroundColor: MobileStyle.mutedColor])
        apply(#"(?m)^#{1,6}(?= )|\*\*|__|~~|(?<!\*)\*(?!\*)"#, [.foregroundColor: MobileStyle.mutedColor])
        for range in code {
            result.addAttributes(
                [
                    .font: UIFont.monospacedSystemFont(ofSize: font.pointSize, weight: .regular),
                    .backgroundColor: UIColor.secondarySystemFill,
                ], range: range)
        }
        let picked = ChatDraftSyntax.tokens(in: text, mentions: mentions, skills: skills, references: references)
        for token in ChatDraftSyntax.allTokens(in: text, picked: picked) {
            if token.kind == "#" {
                // Neutral, so a reference never reads as a file or a skill.
                result.addAttributes(
                    [
                        .font: weight(.traitBold), badge: MobileStyle.textColor.withAlphaComponent(0.08),
                        badgeBorder: MobileStyle.textColor.withAlphaComponent(0.16),
                    ], range: token.range)
            } else {
                result.addAttributes(
                    [.font: weight(.traitBold), badge: UIColor.tertiarySystemFill], range: token.range)
                if token.kind == "$", RuimteSkillNames.title(of: token.value) != nil {
                    // The text keeps its `$`, which is what a person deletes and copies; the mark only covers it.
                    let side = round(font.pointSize * 0.8)
                    let sigil = ("$" as NSString).size(withAttributes: [.font: weight(.traitBold)]).width
                    result.addAttributes(
                        [.foregroundColor: UIColor.clear, ruimteMark: side, .kern: max(0, side + 4 - sigil)],
                        range: NSRange(location: token.range.location, length: 1))
                }
            }
        }
        return result
    }
}
