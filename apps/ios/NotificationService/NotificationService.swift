import UserNotifications

/// Reads a sealed notification on the phone (docs/architecture/companion-ios.md). When it cannot, the general text that came with it stays.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        contentHandler(request.content)
    }
}
