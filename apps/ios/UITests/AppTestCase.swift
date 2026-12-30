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

    /// The button of a list, at the bottom of the lists.
    @MainActor func dock(_ app: XCUIApplication, _ list: String) -> XCUIElement { app.buttons["dock.\(list)"] }

    /// Waits for an element, and scrolls to it: a list makes only the rows that are near the screen.
    @MainActor func scroll(_ app: XCUIApplication, to element: XCUIElement) -> Bool {
        if element.waitForExistence(timeout: 5) { return true }
        for _ in 0..<5 {
            app.swipeUp()
            if element.waitForExistence(timeout: 2) { return true }
        }
        return false
    }

    /// Some phones hide the bar while a list is read, until it is scrolled back a little.
    @MainActor func scrollBack(_ app: XCUIApplication, to button: XCUIElement) -> Bool {
        for _ in 0..<5 {
            if button.waitForExistence(timeout: 2) { return true }
            app.swipeDown()
        }
        return button.waitForExistence(timeout: 5)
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
