import AgetorCrypto
import AgetorModels
import AgetorStore
import Foundation
import UserNotifications

/// Reads a sealed notification on the phone (docs/architecture/companion-ios.md). When it cannot, the general text that came with it stays.
/// It has the push keys and nothing else: no network, and nothing of what the app keeps.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent, let sealed = content.userInfo[ReceivedPush.field] as? String,
            let group = Bundle.main.object(forInfoDictionaryKey: "AgetorPushKeychainGroup") as? String, let keys = try? Keychain.pushKeys(group: group),
            let push = ReceivedPush(sealed: sealed, keys: keys)
        else { return contentHandler(request.content) }
        content.title = push.payload.title.oneLine
        if let subtitle = push.payload.subtitle { content.body = subtitle.visible }
        contentHandler(content)
    }
}
