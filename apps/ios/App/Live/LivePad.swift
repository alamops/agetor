import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

/// The picture of a tab, which takes fingers and the keyboard for it.
struct LivePad: UIViewRepresentable {
    let model: LiveModel
    let tab: LiveTab
    let picture: LivePicture?
    let isWriting: Bool

    func makeUIView(context: Context) -> LivePadView { LivePadView(model) }
    func updateUIView(_ view: LivePadView, context: Context) { view.show(picture, of: tab, isWriting: isWriting) }
}

/// On a page a finger does what it does in a browser: a tap, a scroll, and held down it drags. A device takes the finger as it is. Two
/// fingers make the picture larger, here on the phone alone.
final class LivePadView: UIView, UIKeyInput, UIGestureRecognizerDelegate {
    private let model: LiveModel
    private var fit = LiveFrame()
    private var tab: LiveTab?
    private let content = CALayer()
    /// A finger is down over there.
    private var isDown = false
    private var movedAt = ContinuousClock.now
    /// The page itself moved with the finger last, and not only the picture in its place.
    private var isRolling = false
    /// This finger came down on a page that rolled by itself, and stopped it.
    private var hasStopped = false
    private lazy var press = UILongPressGestureRecognizer(target: self, action: #selector(pressed))
    private lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(panned))

    private var isDevice: Bool { tab?.device != nil }

    init(_ model: LiveModel) {
        self.model = model
        super.init(frame: .zero)
        clipsToBounds = true
        content.contentsGravity = .resize
        layer.addSublayer(content)
        isAccessibilityElement = true
        accessibilityTraits = [.image, .allowsDirectInteraction]

        pan.maximumNumberOfTouches = 1
        pan.allowedScrollTypesMask = .all
        let both = UIPanGestureRecognizer(target: self, action: #selector(movedByTwo))
        both.minimumNumberOfTouches = 2
        both.maximumNumberOfTouches = 2
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched))
        for recognizer in [UITapGestureRecognizer(target: self, action: #selector(tapped)), press, pan, both, pinch] {
            recognizer.delegate = self
            addGestureRecognizer(recognizer)
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(keyboardMoves), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    }

    required init?(coder: NSCoder) { nil }

    // MARK: The picture

    func show(_ picture: LivePicture?, of tab: LiveTab, isWriting: Bool) {
        if tab.id != self.tab?.id {
            fit.reset()
            // No place until there is a picture of this one.
            fit.picture = .zero
        }
        self.tab = tab
        press.minimumPressDuration = tab.device == nil ? 0.4 : 0.2
        accessibilityLabel = "Picture of \(tab.title.oneLine)"
        if let picture { fit.picture = picture.size }
        draw { content.contents = picture?.image }
        if isWriting != isFirstResponder {
            // The view is being updated right now.
            Task { if model.isWriting == isWriting { _ = isWriting ? becomeFirstResponder() : resignFirstResponder() } }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        fit.room = bounds.size
        draw()
    }

    private func draw(_ more: () -> Void = {}) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        more()
        content.frame = fit.rect
        CATransaction.commit()
    }

    // MARK: Fingers

    func gestureRecognizer(_ one: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        // The two that take two fingers.
        ![one, other].contains { $0 === pan || $0 === press || $0 is UITapGestureRecognizer }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        hasStopped = model.stopScrolling()
        super.touchesBegan(touches, with: event)
    }

    @objc private func tapped(_ recognizer: UITapGestureRecognizer) {
        let point = recognizer.location(in: self)
        guard !hasStopped, let place = fit.place(point) else { return }
        fit.tapped(point)
        model.tap(x: place.x, y: place.y)
    }

    @objc private func pressed(_ recognizer: UILongPressGestureRecognizer) {
        if recognizer.state == .began { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        follow(recognizer, from: recognizer.location(in: self))
    }

    @objc private func panned(_ recognizer: UIPanGestureRecognizer) {
        let point = recognizer.location(in: self)
        let distance = recognizer.translation(in: self)
        if isDevice { return follow(recognizer, from: CGPoint(x: point.x - distance.x, y: point.y - distance.y)) }
        let place = fit.nearest(point)
        switch recognizer.state {
        case .began, .changed:
            let rest = fit.move(by: distance)
            draw()
            recognizer.setTranslation(.zero, in: self)
            isRolling = rest != .zero
            if isRolling { model.scroll(by: CGPoint(x: rest.x / fit.scale, y: rest.y / fit.scale), x: place.x, y: place.y) }
        case .ended where isRolling:
            let speed = recognizer.velocity(in: self)
            model.fling(CGPoint(x: speed.x / fit.scale, y: speed.y / fit.scale), x: place.x, y: place.y)
        default: break
        }
    }

    /// One finger that is down, from where it began.
    private func follow(_ recognizer: UIGestureRecognizer, from start: CGPoint) {
        let place = fit.nearest(recognizer.location(in: self))
        switch recognizer.state {
        case .began:
            guard !isDown, let start = fit.place(start) else { return }
            isDown = true
            movedAt = .now
            model.touch(.down, x: start.x, y: start.y)
        case .changed:
            // Each one is a message.
            guard isDown, .now - movedAt > .milliseconds(25) else { return }
            movedAt = .now
            model.touch(.move, x: place.x, y: place.y)
        case .ended, .cancelled, .failed:
            guard isDown else { return }
            isDown = false
            model.touch(.up, x: place.x, y: place.y)
        default: break
        }
    }

    @objc private func pinched(_ recognizer: UIPinchGestureRecognizer) {
        guard recognizer.state == .changed else { return }
        fit.magnify(by: recognizer.scale, around: recognizer.location(in: self))
        recognizer.scale = 1
        draw()
    }

    @objc private func movedByTwo(_ recognizer: UIPanGestureRecognizer) {
        guard recognizer.state == .changed else { return }
        fit.move(by: recognizer.translation(in: self))
        recognizer.setTranslation(.zero, in: self)
        draw()
    }

    // MARK: The keyboard

    override var canBecomeFirstResponder: Bool { true }

    override func resignFirstResponder() -> Bool {
        let isDone = super.resignFirstResponder()
        // The user put the keyboard away with its own key.
        if isDone, model.isWriting { model.isWriting = false }
        return isDone
    }

    @objc private func keyboardMoves(_ notification: Notification) {
        guard let window, let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
        let top = convert(frame, from: window.screen.coordinateSpace).minY
        // The bar with the keys sits on the keyboard.
        fit.covered = max(0, bounds.maxY - top + LiveBar.height)
        UIView.animate(withDuration: 0.25) { self.content.frame = self.fit.rect }
    }

    var hasText: Bool { true }
    var autocorrectionType = UITextAutocorrectionType.no
    var autocapitalizationType = UITextAutocapitalizationType.none
    var spellCheckingType = UITextSpellCheckingType.no
    var smartQuotesType = UITextSmartQuotesType.no
    var smartDashesType = UITextSmartDashesType.no

    func insertText(_ text: String) { if text == "\n" { model.press(.enter) } else { model.type(text) } }
    func deleteBackward() { model.press(.backspace) }

    private static let keys: [UIKeyboardHIDUsage: LiveKey] = [
        .keyboardEscape: .escape, .keyboardTab: .tab, .keyboardDeleteForward: .delete, .keyboardLeftArrow: .arrowLeft, .keyboardRightArrow: .arrowRight,
        .keyboardUpArrow: .arrowUp, .keyboardDownArrow: .arrowDown,
    ]

    /// The keys of a real keyboard that write nothing.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let others = presses.filter { press in
            guard let key = press.key, key.modifierFlags.isDisjoint(with: [.command, .control, .alternate]), let name = Self.keys[key.keyCode] else { return true }
            model.press(name)
            return false
        }
        if !others.isEmpty { super.pressesBegan(others, with: event) }
    }
}
