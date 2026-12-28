import XCTest

final class WelcomeTests: XCTestCase {
    @MainActor func testTheAppOpensOnTheWelcomeScreen() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Agetor"].waitForExistence(timeout: 60))
    }
}
