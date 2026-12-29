import XCTest

final class WelcomeTests: AppTestCase {
    @MainActor func testTheAppOpensOnTheWelcomeScreen() {
        let app = XCUIApplication()
        app.launchArguments = ["-clean"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Agetor"].waitForExistence(timeout: 60))
        app.buttons["Try the demo"].tap()
        XCTAssertTrue(app.staticTexts["Needs you"].waitForExistence(timeout: 20))
    }
}
