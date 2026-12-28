import AgetorCrypto
import AgetorFeatures
import AgetorSession
import AgetorStore
import Foundation
import UIKit
import UserNotifications

/// What SwiftUI has no words for: the push token, and notifications that arrive or are tapped.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let start = Start()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        let name = Bundle.main.object(forInfoDictionaryKey: "AgetorPushEnvironment") as? String
        guard let environment = name.flatMap(PushToken.Environment.init) else { return }
        start.app?.received(PushToken(bytes: Bytes(token), environment: environment))
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let sealed = notification.request.content.userInfo[ReceivedPush.field] as? String
        nonisolated(unsafe) let done = done
        Task { @MainActor in done(sealed.map { start.app?.shows(push: $0) ?? true } ?? true ? [.banner, .list, .sound] : []) }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void
    ) {
        let sealed = response.notification.request.content.userInfo[ReceivedPush.field] as? String
        nonisolated(unsafe) let done = done
        Task { @MainActor in
            if let sealed { start.tapped(sealed) }
            done()
        }
    }
}

/// The notifications of iOS.
struct SystemNotifications: NotificationSystem {
    func permission() async -> Notifications.Permission {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .notDetermined: .notAsked
        case .denied: .denied
        default: .allowed
        }
    }

    func ask() async { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) }

    func requestToken() async { await MainActor.run { UIApplication.shared.registerForRemoteNotifications() } }

    func delivered() async -> [String: String] {
        await withCheckedContinuation { answer in
            UNUserNotificationCenter.current().getDeliveredNotifications { notifications in
                var found: [String: String] = [:]
                for notification in notifications {
                    if let sealed = notification.request.content.userInfo[ReceivedPush.field] as? String { found[notification.request.identifier] = sealed }
                }
                answer.resume(returning: found)
            }
        }
    }

    func remove(_ ids: [String]) { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids) }
}
