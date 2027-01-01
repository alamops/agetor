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

    /// The words and signs of each `Tone`.
    static let asks = Color(light: 0x874C00, dark: 0xFFBD59)
    static let works = Color(light: 0x00637C, dark: 0x5FD4F4)
    static let shows = Color(light: 0x6636CC, dark: 0xBBA2FF)
    static let good = Color(light: 0x086846, dark: 0x55DBA6)
    static let bad = Color(light: 0xAB2340, dark: 0xFF8092)

    fileprivate init(light: UInt32, dark: UInt32) { self.init(uiColor: UIColor { UIColor(hex: $0.userInterfaceStyle == .dark ? dark : light) }) }

    /// The same on every screen.
    init(hex: UInt32) { self.init(uiColor: UIColor(hex: hex)) }
}

/// Each says one thing: it waits for you, it works, it is ready for a look, it went well, it went wrong.
struct Tone {
    /// For words and signs.
    let ink: Color
    /// For what is under them and around them. A dark ink makes a muddy light.
    let light: Color

    static let asks = Tone(ink: .asks, light: Color(light: 0xFF9F1A, dark: 0xFFBD59))
    static let works = Tone(ink: .works, light: Color(light: 0x12B5DB, dark: 0x5FD4F4))
    static let shows = Tone(ink: .shows, light: Color(light: 0x8B5CF6, dark: 0xBBA2FF))
    static let good = Tone(ink: .good, light: Color(light: 0x1DBF85, dark: 0x55DBA6))
    static let bad = Tone(ink: .bad, light: Color(light: 0xF2495C, dark: 0xFF8092))
    static let accent = Tone(ink: .accentColor, light: Color(light: 0x3D82F6, dark: 0x5B9DFF))
    static let quiet = Tone(ink: Color(light: 0x55617A, dark: 0xA9B4CA), light: Color(light: 0x7D8CA8, dark: 0x8796B4))
}

extension UIColor {
    fileprivate convenience init(hex: UInt32) {
        self.init(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

extension ShapeStyle where Self == LinearGradient {
    /// The blue of the logo, for white words on it.
    static var steel: LinearGradient { LinearGradient(colors: [Color(hex: 0x276CE8), Color(hex: 0x1449B8)], startPoint: .topLeading, endPoint: .bottomTrailing) }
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
