import AgetorSession
import Foundation

/// The last call that got no answer. The same one again within the ten minutes in which the Mac knows it is done once.
struct Once {
    private var last: (request: Request, at: Date)?

    /// `request` with the name of the last call, when it is the same one.
    mutating func again(_ request: Request) -> Request {
        if let last, last.request.route == request.route, last.request.body == request.body, last.at.timeIntervalSinceNow > -9 * 60 { return last.request }
        last = (request, .now)
        return request
    }

    /// The Mac took it, or refused it: the next one is another one.
    mutating func settle() { last = nil }

    mutating func settle(_ problem: Problem) { if case .refused = problem { last = nil } }
}
