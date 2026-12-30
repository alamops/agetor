import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

/// What a terminal shows, which takes fingers and the keyboard for it.
struct TerminalPad: UIViewRepresentable {
    let model: TerminalModel
    let screen: TerminalScreen?
    let isWriting: Bool

    func makeUIView(context: Context) -> TerminalPadView { TerminalPadView(model) }
    func updateUIView(_ view: TerminalPadView, context: Context) { view.show(screen, isWriting: isWriting) }
}

/// The font, and how large a cell is in it. Every character stands in its column, whatever its own width is.
struct TerminalFont {
    static let sizes: ClosedRange<CGFloat> = 7...28
    let size: CGFloat
    let regular: UIFont
    let bold: UIFont
    let cell: CGSize

    init(size: CGFloat) {
        self.size = size
        regular = .monospacedSystemFont(ofSize: size, weight: .regular)
        bold = .monospacedSystemFont(ofSize: size, weight: .bold)
        cell = CGSize(width: ("M" as NSString).size(withAttributes: [.font: regular]).width, height: ceil(regular.lineHeight))
    }

    func font(_ marks: Int64) -> UIFont {
        let font = marks & TerminalMarks.bold != 0 ? bold : regular
        guard marks & TerminalMarks.italic != 0, let slanted = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) else { return font }
        return UIFont(descriptor: slanted, size: size)
    }
}

/// One line. It is drawn again only when it changed.
private final class TerminalLineView: UIView {
    var line: TerminalLine? { didSet { if line != oldValue { setNeedsDisplay() } } }
    var font = TerminalFont(size: 12) { didSet { if font.size != oldValue.size { setNeedsDisplay() } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        contentMode = .redraw
        isUserInteractionEnabled = false
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: Self, _) in view.setNeedsDisplay() }
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ rect: CGRect) {
        guard let line, let context = UIGraphicsGetCurrentContext() else { return }
        var column = 0
        for run in line.runs {
            draw(run, at: column, in: context)
            column += Int(run.cells)
        }
    }

    private func draw(_ run: TerminalRun, at column: Int, in context: CGContext) {
        let isDark = traitCollection.userInterfaceStyle == .dark
        let marks = run.marks ?? 0
        func has(_ mark: Int64) -> Bool { marks & mark != 0 }
        // Bold text in one of the first colors has the bright one, as on the computer.
        let code = run.fg.map { has(TerminalMarks.bold) && $0 < 8 ? $0 + 8 : $0 }
        var text = code.map { UIColor(rgb: run.bg == nil && !has(TerminalMarks.inverse) ? TerminalPalette.text($0, onBlack: isDark) : TerminalPalette.color($0)) } ?? .label
        var back = run.bg.map { UIColor(rgb: TerminalPalette.color($0)) }
        if has(TerminalMarks.inverse) { (text, back) = (back ?? .systemBackground, text) }
        let cell = font.cell
        let place = CGRect(x: CGFloat(column) * cell.width, y: 0, width: CGFloat(run.cells) * cell.width, height: bounds.height)
        if let back {
            context.setFillColor(back.resolvedColor(with: traitCollection).cgColor)
            context.fill(place)
        }
        guard !has(TerminalMarks.hidden) else { return }
        if has(TerminalMarks.dim) { text = text.withAlphaComponent(0.6) }
        var looks: [NSAttributedString.Key: Any] = [.font: font.font(marks), .foregroundColor: text]
        if has(TerminalMarks.underline) { looks[.underlineStyle] = NSUnderlineStyle.single.rawValue }
        if has(TerminalMarks.strike) { looks[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
        guard !run.text.utf8.allSatisfy({ $0 < 0x80 }) else { return (run.text as NSString).draw(at: place.origin, withAttributes: looks) }
        // A character of another font has another width. All of one run take the same number of cells.
        let characters = Array(run.text)
        let each = Int(run.cells) / characters.count
        guard each > 0, each * characters.count == Int(run.cells) else { return (run.text as NSString).draw(at: place.origin, withAttributes: looks) }
        for (index, character) in characters.enumerated() where character != " " || marks != 0 {
            (String(character) as NSString).draw(at: CGPoint(x: place.minX + CGFloat(index * each) * cell.width, y: 0), withAttributes: looks)
        }
    }
}

extension UIColor {
    fileprivate convenience init(rgb: UInt32) {
        self.init(red: CGFloat(rgb >> 16 & 0xff) / 255, green: CGFloat(rgb >> 8 & 0xff) / 255, blue: CGFloat(rgb & 0xff) / 255, alpha: 1)
    }
}

/// A finger scrolls through the history, or what a program shows when that scrolls by itself. A tap brings the keyboard, and two fingers change
/// the size of the text.
final class TerminalPadView: UIScrollView, UIScrollViewDelegate, UIKeyInput {
    private static let margin: CGFloat = 4
    private static let sizeKey = "terminal.textSize"

    private let model: TerminalModel
    private var screen: TerminalScreen?
    private var font: TerminalFont
    /// Those that are in view, by the number of the line.
    private var lines: [Int64: TerminalLineView] = [:]
    private var spare: [TerminalLineView] = []
    private let cursor = UIView()
    /// It stays at the newest line until the user scrolls away from it.
    private var follows = true
    private var measured = (cols: 0, rows: 0)
    private var pinchedFrom: CGFloat = 0
    private lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(panned))

    init(_ model: TerminalModel) {
        self.model = model
        let chosen = UserDefaults.standard.double(forKey: Self.sizeKey)
        let usual = min(max(10, UIFontMetrics(forTextStyle: .footnote).scaledValue(for: 12)), 20)
        font = TerminalFont(size: Self.sizes(chosen > 0 ? chosen : usual))
        super.init(frame: .zero)
        delegate = self
        backgroundColor = .systemBackground
        alwaysBounceVertical = true
        contentInsetAdjustmentBehavior = .never
        cursor.layer.cornerRadius = 1
        cursor.isUserInteractionEnabled = false
        addSubview(cursor)

        isAccessibilityElement = true
        accessibilityLabel = "Terminal"
        accessibilityIdentifier = "terminal.pad"
        accessibilityTraits = [.updatesFrequently, .allowsDirectInteraction]

        // Two are for the size.
        panGestureRecognizer.maximumNumberOfTouches = 1
        pan.maximumNumberOfTouches = 1
        pan.allowedScrollTypesMask = .all
        pan.isEnabled = false
        addGestureRecognizer(pan)
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))
        addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(pinched)))
    }

    required init?(coder: NSCoder) { nil }

    private static func sizes(_ size: CGFloat) -> CGFloat { min(max(TerminalFont.sizes.lowerBound, size), TerminalFont.sizes.upperBound) }

    // MARK: What it shows

    func show(_ screen: TerminalScreen?, isWriting: Bool) {
        if screen?.tab != self.screen?.tab {
            follows = true
            stopRepeating()
        }
        // The oldest lines go, and what the user reads stays where it is.
        let gone = follows || screen?.age != self.screen?.age ? 0 : (screen?.first ?? 0) - (self.screen?.first ?? 0)
        self.screen = screen
        if gone > 0 { contentOffset.y = max(0, contentOffset.y - CGFloat(gone) * font.cell.height) }
        let scrolls = screen?.scrolls ?? false
        pan.isEnabled = scrolls
        isScrollEnabled = !scrolls
        if scrolls { follows = true }
        place()
        accessibilityValue = screen?.visibleText
        if isWriting != isFirstResponder {
            // The view is being updated right now.
            Task { if model.isWriting == isWriting { _ = isWriting ? becomeFirstResponder() : resignFirstResponder() } }
        }
        showCursor()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        measure()
        place()
    }

    /// How much fits, which is the size that the shell gets.
    private func measure() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let new = (cols: Int((bounds.width - 2 * Self.margin) / font.cell.width), rows: Int((bounds.height - 2 * Self.margin) / font.cell.height))
        guard new != measured else { return }
        measured = new
        model.resize(cols: new.cols, rows: new.rows)
    }

    /// Puts the lines in view where they belong.
    private func place() {
        let height = font.cell.height
        let first = screen?.first ?? 0
        let size = CGSize(width: bounds.width, height: CGFloat(screen?.count ?? 0) * height + 2 * Self.margin)
        if contentSize != size { contentSize = size }
        if follows {
            // The screen itself, and not only its last lines: in the size of before it may be higher than this view.
            let end = max(0, size.height - bounds.height)
            if contentOffset.y != end, !isDragging, !isDecelerating { contentOffset.y = end }
        }
        let above = Int64(max(0, (contentOffset.y - Self.margin) / height))
        let visible = first + above..<max(first + above, min(screen?.end ?? 0, first + above + Int64(bounds.height / height) + 2))
        for (at, view) in lines where !visible.contains(at) || screen?.line(at) == nil {
            view.isHidden = true
            spare.append(view)
            lines[at] = nil
        }
        for at in visible {
            guard let line = screen?.line(at) else { continue }
            let view = lines[at] ?? spare.popLast() ?? {
                let new = TerminalLineView(frame: .zero)
                insertSubview(new, belowSubview: cursor)
                return new
            }()
            lines[at] = view
            view.isHidden = false
            view.font = font
            view.line = line
            view.frame = CGRect(x: Self.margin, y: Self.margin + CGFloat(at - first) * height, width: max(0, size.width - Self.margin), height: height)
        }
        if let place = screen?.cursor {
            cursor.isHidden = false
            cursor.frame = CGRect(x: Self.margin + CGFloat(place.x) * font.cell.width, y: Self.margin + CGFloat(place.at - first) * height, width: font.cell.width, height: height)
        } else {
            cursor.isHidden = true
        }
    }

    /// Filled while the keyboard writes there.
    private func showCursor() {
        cursor.backgroundColor = isFirstResponder ? tintColor.withAlphaComponent(0.5) : .clear
        cursor.layer.borderWidth = isFirstResponder ? 0 : 1
        cursor.layer.borderColor = tintColor.cgColor
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if isDragging || isDecelerating { follows = contentOffset.y >= contentSize.height - bounds.height - font.cell.height }
    }

    // MARK: Fingers

    @objc private func tapped(_ recognizer: UITapGestureRecognizer) { if !model.isLocked { model.isWriting = true } else { model.unlock() } }

    /// Over a program that scrolls by itself.
    @objc private func panned(_ recognizer: UIPanGestureRecognizer) {
        guard recognizer.state == .began || recognizer.state == .changed else { return }
        let lines = (recognizer.translation(in: self).y / font.cell.height).rounded(.towardZero)
        guard lines != 0 else { return }
        recognizer.setTranslation(CGPoint(x: 0, y: recognizer.translation(in: self).y - lines * font.cell.height), in: self)
        let point = recognizer.location(in: self)
        model.scroll(lines: Int(lines), x: Int(max(0, point.x) / font.cell.width), y: Int(max(0, point.y - contentOffset.y) / font.cell.height))
    }

    @objc private func pinched(_ recognizer: UIPinchGestureRecognizer) {
        switch recognizer.state {
        case .began: pinchedFrom = font.size
        case .changed:
            let size = Self.sizes((pinchedFrom * recognizer.scale * 2).rounded() / 2)
            guard size != font.size else { return }
            font = TerminalFont(size: size)
            follows = true
            setNeedsLayout()
        case .ended: UserDefaults.standard.set(Double(font.size), forKey: Self.sizeKey)
        default: break
        }
    }

    // MARK: The keyboard

    override var canBecomeFirstResponder: Bool { true }

    override func becomeFirstResponder() -> Bool {
        let isDone = super.becomeFirstResponder()
        showCursor()
        return isDone
    }

    override func resignFirstResponder() -> Bool {
        let isDone = super.resignFirstResponder()
        stopRepeating()
        showCursor()
        // The user put the keyboard away with its own key.
        if isDone, model.isWriting { model.isWriting = false }
        return isDone
    }

    var hasText: Bool { true }
    var autocorrectionType = UITextAutocorrectionType.no
    var autocapitalizationType = UITextAutocapitalizationType.none
    var spellCheckingType = UITextSpellCheckingType.no
    var smartQuotesType = UITextSmartQuotesType.no
    var smartDashesType = UITextSmartDashesType.no
    var smartInsertDeleteType = UITextSmartInsertDeleteType.no

    func insertText(_ text: String) {
        follows = true
        if text == "\n" { model.press(.enter) } else { model.type(text) }
    }

    func deleteBackward() { model.press(.backspace) }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool { action == #selector(paste(_:)) && UIPasteboard.general.hasStrings }
    override func paste(_ sender: Any?) { if let text = UIPasteboard.general.string { model.paste(text) } }

    // MARK: A real keyboard

    private static let keys: [UIKeyboardHIDUsage: TerminalKey] = [
        .keyboardEscape: .escape, .keyboardTab: .tab, .keyboardDeleteForward: .delete, .keyboardDeleteOrBackspace: .backspace, .keyboardReturnOrEnter: .enter,
        .keyboardLeftArrow: .arrowLeft, .keyboardRightArrow: .arrowRight, .keyboardUpArrow: .arrowUp, .keyboardDownArrow: .arrowDown, .keyboardHome: .home, .keyboardEnd: .end,
        .keyboardPageUp: .pageUp, .keyboardPageDown: .pageDown,
    ]
    private var repeating: (key: UIKeyboardHIDUsage, task: Task<Void, Never>)?

    private func stopRepeating() {
        repeating?.task.cancel()
        repeating = nil
    }

    /// What a key does that writes nothing by itself: those with a name, and letters with Control or Option.
    private func command(of key: UIKey) -> (@MainActor () -> Void)? {
        let held = key.modifierFlags
        guard !held.contains(.command) else { return nil }
        let (ctrl, alt, shift) = (held.contains(.control), held.contains(.alternate), held.contains(.shift))
        if let name = Self.keys[key.keyCode] { return { [model] in model.press(name, ctrl: ctrl, alt: alt, shift: shift) } }
        // Option writes other characters on many keyboards, so by itself it stays what it is there. A key without a character has a long name.
        guard ctrl, key.charactersIgnoringModifiers.count == 1 else { return nil }
        let letter = key.charactersIgnoringModifiers
        return { [model] in model.type(letter, ctrl: true, alt: alt) }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let others = presses.filter { press in
            guard let key = press.key, let command = command(of: key) else { return true }
            stopRepeating()
            follows = true
            command()
            repeating = (
                key.keyCode,
                Task {
                    try? await Task.sleep(for: .milliseconds(400))
                    while !Task.isCancelled {
                        command()
                        try? await Task.sleep(for: .milliseconds(40))
                    }
                }
            )
            return false
        }
        if !others.isEmpty { super.pressesBegan(others, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        if presses.contains(where: { $0.key?.keyCode == repeating?.key }) { stopRepeating() }
        super.pressesEnded(presses, with: event)
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        stopRepeating()
        super.pressesCancelled(presses, with: event)
    }
}
