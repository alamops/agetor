import SwiftUI
import UIKit

/// The colors of the app, for a light and a dark screen (docs/architecture/companion-ios.md, "The look"). The blue is the logo's.
extension Color {
    /// Behind everything.
    static let canvas = Color(light: 0xF2F5FA, dark: 0x080B12)
    /// What stands on the canvas.
    static let card = Color(light: 0xFFFFFF, dark: 0x121825)
    /// What is set into a card: code, fields, quotes.
    static let inset = Color(light: 0xEDF1F8, dark: 0x1B2333)
    static let hairline = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.09) : UIColor(red: 0.06, green: 0.12, blue: 0.24, alpha: 0.09) })

    /// Each says one thing: it waits for you, it works, it is ready for a look, it went well, it went wrong.
    static let asks = Color(light: 0x945500, dark: 0xFFBD59)
    static let works = Color(light: 0x00708F, dark: 0x5FD4F4)
    static let shows = Color(light: 0x6A3BD1, dark: 0xBBA2FF)
    static let good = Color(light: 0x0A7550, dark: 0x55DBA6)
    static let bad = Color(light: 0xBF2C47, dark: 0xFF8799)

    private init(light: UInt32, dark: UInt32) { self.init(uiColor: UIColor { UIColor(hex: $0.userInterfaceStyle == .dark ? dark : light) }) }

    /// The same on every screen.
    init(hex: UInt32) { self.init(uiColor: UIColor(hex: hex)) }
}

extension UIColor {
    fileprivate convenience init(hex: UInt32) {
        self.init(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

extension ShapeStyle where Self == LinearGradient {
    /// The blue of the logo, for white words on it.
    static var steel: LinearGradient { LinearGradient(colors: [Color(hex: 0x2A72F2), Color(hex: 0x1449B8)], startPoint: .topLeading, endPoint: .bottomTrailing) }
    /// What waits for the user, for `Color.onAmber` on it.
    static var amber: LinearGradient { LinearGradient(colors: [Color(hex: 0xFFCB6B), Color(hex: 0xF59A1B)], startPoint: .topLeading, endPoint: .bottomTrailing) }
}

extension Color {
    static let onAmber = Color(hex: 0x3B2300)
}

extension Font {
    /// The wide letters are for names of places, never for what somebody wrote.
    static let place = Font.title2.weight(.bold).width(.expanded)
    static let part = Font.subheadline.weight(.semibold).width(.expanded)
}
