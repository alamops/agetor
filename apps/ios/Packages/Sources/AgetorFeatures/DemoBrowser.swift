import AgetorModels
import AgetorSession

/// The browser of the demo: a page and a simulator, which stand still.
enum DemoBrowser {
    private static let page = LiveTab(
        id: "page", title: "Shop: red shoes", address: "http://localhost:3000/search?color=red", accounts: "Test accounts", agents: true, loading: false, canGoBack: true,
        canGoForward: false, problem: nil, watchOnly: false, device: nil)
    private static let app = LiveTab(
        id: "app", title: "iPhone 17 Pro", address: "", accounts: nil, agents: false, loading: false, canGoBack: false, canGoForward: false, problem: nil,
        watchOnly: false, device: LiveDevice(platform: .ios, os: "iOS 26.2", buttons: [.home, .turn]))

    private static func picture(of tab: String, _ n: Int64) -> LiveUpdate {
        let (width, height): (Int64, Int64) = tab == page.id ? (390, 640) : (393, 852)
        return .picture(
            LivePictureMessage(
                live: "demo", tab: tab, n: n, width: width, height: height, across: width * 2, down: height * 2, x: 0, y: 0, partWidth: width * 2, partHeight: height * 2),
            tab == page.id ? DemoPictures.page : DemoPictures.app)
    }

    static func open() -> LiveLine {
        let (line, commands, updates) = LiveLine.make()
        Task {
            var tabs = [page, app]
            var shown: String? = page.id
            var pictures: Int64 = 1
            var (shows, typing): (Int64, Bool) = (0, false)
            func tell() { updates.yield(.state(LiveStateMessage(live: "demo", shows: shows, tabs: tabs, shown: shown, ask: nil, typing: typing))) }
            tell()
            updates.yield(picture(of: page.id, pictures))
            for await command in commands {
                switch command {
                case .show(let n, let tab, _, _, _, _):
                    shows = n
                    guard let tab, tab != shown else {
                        tell()
                        continue
                    }
                    (shown, typing) = (tab, false)
                    pictures += 1
                    tell()
                    updates.yield(picture(of: tab, pictures))
                case .act(.tap(_, _, let y)) where shown == page.id && (70...120).contains(y):
                    typing = true
                    tell()
                case .act(.close(let tab)):
                    tabs.removeAll { $0.id == tab }
                    if shown == tab { shown = nil }
                    tell()
                case .act(.devices):
                    updates.yield(
                        .devices([
                            LiveSystem(platform: .ios, missing: nil, devices: [FoundDevice(id: "ios:1", name: "iPhone 17 Pro", os: "iOS 26.2", running: true)]),
                            LiveSystem(platform: .android, missing: "Android Studio isn't installed on the demo computer.", devices: []),
                        ]))
                case .act(.scroll), .act(.touch), .drawn: break
                case .act: updates.yield(.note("This is a demo, so nothing happens there."))
                }
            }
            updates.finish()
        }
        return line
    }
}
