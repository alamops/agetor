import XCTest

/// What the tests that go through the app share.
class AppTestCase: XCTestCase {
    private var isReporting = false

    /// Keeps a picture of the screen in the test's result.
    @MainActor func keep(_ name: String) {
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    /// Waits for an element, and scrolls to it: a list makes only the rows that are near the screen.
    @MainActor func scroll(_ app: XCUIApplication, to element: XCUIElement) -> Bool {
        if element.waitForExistence(timeout: 5) { return true }
        for _ in 0..<5 {
            app.swipeUp()
            if element.waitForExistence(timeout: 2) { return true }
        }
        return false
    }

    /// Writes what was on the screen to the log when a test fails.
    override func record(_ issue: XCTIssue) {
        if !isReporting {
            isReporting = true
            MainActor.assumeIsolated { print(XCUIApplication().debugDescription) }
            isReporting = false
        }
        super.record(issue)
    }
}
