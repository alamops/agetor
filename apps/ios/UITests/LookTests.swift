import XCTest

/// The main screens for a person to judge the look, and a tour of them to record.
final class LookTests: AppTestCase {
    @MainActor private func launch(_ more: String...) -> XCUIApplication {
        continueAfterFailure = true
        let app = XCUIApplication()
        app.launchArguments = ["-demo-full"] + more
        app.launch()
        XCTAssertTrue(app.staticTexts["Sign in with passkeys"].waitForExistence(timeout: 60))
        return app
    }

    @MainActor private func open(_ app: XCUIApplication, _ text: String) {
        let element = app.staticTexts[text].firstMatch
        XCTAssertTrue(scroll(app, to: element), "no “\(text)”")
        if element.frame.maxY > app.frame.maxY - 170 { app.swipeUp() }
        element.tap()
    }

    @MainActor private func shoot(_ name: String) async throws {
        try await Task.sleep(for: .seconds(1.5))
        keep(name)
    }

    @MainActor func testPictures() async throws {
        var app = launch("-still")
        try await shoot("1 inbox")
        app.swipeUp()
        try await shoot("2 inbox, further down")
        dock(app, "Projects").tap()
        try await shoot("3 projects")
        let chat = app.buttons.matching(identifier: "Chat with the orchestrator")
        XCTAssertTrue(chat.firstMatch.waitForExistence(timeout: 20))
        chat.element(boundBy: chat.count - 1).tap()
        try await shoot("4 chat with the orchestrator")
        app.terminate()

        app = launch("-still")
        open(app, "Show when an order arrives")
        try await shoot("5 task that asks")
        let option = app.buttons.containing(.staticText, identifier: "Full date").firstMatch
        if option.waitForExistence(timeout: 10) { option.tap() }
        try await shoot("6 answer picked")
        app.terminate()

        app = launch("-still")
        open(app, "Find products by color")
        try await shoot("7 task that runs")
        app.terminate()

        app = launch("-still")
        open(app, "Sign in with passkeys")
        try await shoot("8 task with a plan")
        app.terminate()

        app = launch("-still")
        dock(app, "Board").tap()
        try await shoot("9 board")
    }

    @MainActor func testMorePictures() async throws {
        var app = launch("-still")
        app.buttons["Settings"].firstMatch.tap()
        try await shoot("10 settings")
        app.terminate()

        app = launch("-still")
        open(app, "One page checkout")
        try await shoot("11 pipeline")
        app.terminate()

        app = launch("-still")
        open(app, "Sell gift cards")
        try await shoot("12 blocked pipeline")
        app.terminate()

        app = launch("-still")
        open(app, "Find products by color")
        app.buttons["Task actions"].firstMatch.tap()
        app.buttons["Details"].firstMatch.tap()
        try await shoot("13 details")
        app.terminate()

        for (name, more) in [("14 welcome", []), ("15 lock", ["-locked"])] {
            let app = XCUIApplication()
            app.launchArguments = ["-still", "-clean"] + more
            app.launch()
            try await Task.sleep(for: .seconds(3))
            try await shoot(name)
            app.terminate()
        }
    }

    @MainActor func testTourOfLists() async throws {
        let app = launch()
        try await Task.sleep(for: .seconds(3))
        dock(app, "Board").tap()
        try await Task.sleep(for: .seconds(2))
        app.swipeUp()
        try await Task.sleep(for: .seconds(1))
        dock(app, "Projects").tap()
        try await Task.sleep(for: .seconds(2.5))
        dock(app, "Inbox").tap()
        try await Task.sleep(for: .seconds(2))
        app.swipeUp()
        try await Task.sleep(for: .seconds(1.5))
    }

    @MainActor func testTourOfChat() async throws {
        let app = launch()
        open(app, "Show when an order arrives")
        let option = app.buttons.containing(.staticText, identifier: "Full date").firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 20))
        try await Task.sleep(for: .seconds(1))
        option.tap()
        try await Task.sleep(for: .seconds(1))
        app.buttons["Send the answer"].tap()
        try await Task.sleep(for: .seconds(3))
        let field = app.textFields["Write to the agent"].exists ? app.textFields["Write to the agent"] : app.textViews["Write to the agent"]
        field.tap()
        field.typeText("Use the short month")
        try await Task.sleep(for: .seconds(0.6))
        app.buttons["Send"].tap()
        try await Task.sleep(for: .seconds(3))
    }
}
