import XCTest

/// Pictures of the screens that `DemoTests` doesn't stop at, from the demo with one of everything. They are for people to look at, so
/// they run only when a pull request asks for them (docs/architecture/companion-ios.md, "Checks").
final class ScreenTests: AppTestCase {
    @MainActor private func launch(_ more: String...) -> XCUIApplication {
        // One screen that isn't found must not cost the pictures of the others.
        continueAfterFailure = true
        let app = XCUIApplication()
        app.launchArguments = ["-still", "-demo-full"] + more
        app.launch()
        XCTAssertTrue(app.staticTexts["Sign in with passkeys"].waitForExistence(timeout: 60))
        return app
    }

    /// Any element with this text at the start of its label.
    @MainActor private func find(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@ AND elementType != %d", text, XCUIElement.ElementType.application.rawValue)).firstMatch
    }

    /// Waits for the text, lets the animation end, and keeps the picture.
    @MainActor private func shoot(_ app: XCUIApplication, _ name: String, with text: String) async throws {
        XCTAssertTrue(find(app, text).waitForExistence(timeout: 20), "\(name): no “\(text)”")
        try await Task.sleep(for: .seconds(1))
        keep(name)
    }

    @MainActor private func open(_ app: XCUIApplication, _ text: String) {
        let element = app.staticTexts[text].firstMatch
        XCTAssertTrue(scroll(app, to: element), "no “\(text)”")
        guard element.exists else { return }
        // A row at the end of the screen is under the bar with the search field, which takes the tap.
        if element.frame.maxY > app.frame.maxY - 140 {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)).press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)))
        }
        element.tap()
    }

    @MainActor private func press(_ app: XCUIApplication, _ label: String) {
        let button = app.buttons[label].firstMatch
        XCTAssertTrue(scroll(app, to: button), "no button “\(label)”")
        guard button.exists else { return }
        button.tap()
    }

    @MainActor private func show(_ app: XCUIApplication, list: String) { dock(app, list).tap() }

    /// Asks iOS for the camera, and answers it.
    @MainActor private func camera(_ answers: [String]) async throws -> XCUIApplication {
        continueAfterFailure = true
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .camera)
        app.launchArguments = ["-still", "-clean"]
        app.launch()
        XCTAssertTrue(app.buttons["Pair a computer"].waitForExistence(timeout: 60))
        try await Task.sleep(for: .seconds(1))
        keep("30 welcome")
        app.buttons["Pair a computer"].tap()
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let answer = system.buttons.matching(NSPredicate(format: "label IN %@", answers)).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 20))
        answer.tap()
        // A tap can come before iOS takes one, and an alert that stays keeps every app after this one from starting.
        for _ in 0..<3 where !answer.waitForNonExistence(timeout: 3) { answer.tap() }
        return app
    }

    @MainActor func testScanning() async throws {
        let app = try await camera(["Allow", "OK"])
        try await shoot(app, "31 scan the code", with: "On your computer, choose")
    }

    @MainActor func testWithoutTheCamera() async throws {
        let app = try await camera(["Don’t Allow", "Don't Allow"])
        try await shoot(app, "32 no camera", with: "The camera is off")
    }

    @MainActor func testInboxAndBoard() async throws {
        let app = launch()
        try await shoot(app, "33 full inbox", with: "Needs you")
        app.swipeUp()
        try await shoot(app, "34 rest of the inbox", with: "Blog")
        app.swipeDown()
        press(app, "New")
        try await shoot(app, "35 new", with: "New project")
        app.buttons["New task"].tap()
        XCTAssertTrue(find(app, "What should it do?").waitForExistence(timeout: 20) || app.textFields.firstMatch.exists)
        app.swipeUp()
        try await shoot(app, "36 who does the task", with: "Who does it")
        app.terminate()

        let again = launch()
        show(again, list: "Board")
        press(again, "Archived")
        try await shoot(again, "37 archived", with: "Draw a new logo")
    }

    @MainActor func testProjectsWithTheOrchestrator() async throws {
        let app = launch()
        show(app, list: "Projects")
        try await shoot(app, "38 projects", with: "Chat with the orchestrator")
        let counts = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Tasks'"))
        XCTAssertTrue(counts.firstMatch.waitForExistence(timeout: 20))
        counts.element(boundBy: counts.count - 1).tap()
        try await shoot(app, "85 tasks of a project", with: "Let people review products")
        show(app, list: "Projects")
        let chat = app.buttons.matching(identifier: "Chat with the orchestrator")
        XCTAssertTrue(chat.firstMatch.waitForExistence(timeout: 20))
        // The blog comes first.
        chat.element(boundBy: chat.count - 1).tap()
        try await shoot(app, "39 chat with the orchestrator", with: "For the sizes")
    }

    @MainActor func testWhatARunningTaskShows() async throws {
        let app = launch()
        open(app, "Find products by color")
        let steps = find(app, "2 of 4 steps done")
        XCTAssertTrue(steps.waitForExistence(timeout: 20))
        steps.tap()
        try await shoot(app, "40 steps of a task", with: "Try it on a phone")
        press(app, "Message options")
        try await shoot(app, "41 message options", with: "Save as a draft")
        app.tap()
        press(app, "Task actions")
        app.buttons["Details"].tap()
        try await shoot(app, "42 details", with: "Subagents")
    }

    @MainActor func testWhatAnAgentDid() async throws {
        let app = launch()
        open(app, "Show when an order arrives")
        let call = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'bun test order'")).firstMatch
        XCTAssertTrue(call.waitForExistence(timeout: 20))
        // The chat is at its end, where the call can be under the bar on top.
        for _ in 0..<4 where !call.isHittable { app.swipeDown() }
        call.tap()
        try await shoot(app, "43 what the agent ran", with: "12 pass")
        press(app, "Task actions")
        try await shoot(app, "44 actions of a task", with: "Details")
        app.terminate()

        // One that works can't be edited.
        let again = launch()
        show(again, list: "Board")
        open(again, "Let people review products")
        press(again, "Task actions")
        press(again, "Edit…")
        try await shoot(again, "45 edit a task", with: "Who does it")
    }

    @MainActor func testPermissions() async throws {
        let app = launch()
        open(app, "Make the product pictures smaller")
        try await shoot(app, "46 permission", with: "Asks for permission")
        press(app, "Yes…")
        try await shoot(app, "47 approve a permission", with: "What it offers")
        app.terminate()

        let again = launch()
        open(again, "Hide shoes that are sold out")
        try await shoot(again, "48 permission with a reason", with: "Asks for permission")
    }

    @MainActor func testAPlanIsEdited() async throws {
        let app = launch()
        open(app, "Make the start page faster")
        try await shoot(app, "49 plan of another agent", with: "Has a plan for you")
        press(app, "Edit it…")
        try await shoot(app, "50 edit a plan", with: "Edit the plan")
    }

    @MainActor func testABlockedPipeline() async throws {
        let app = launch()
        open(app, "Sell gift cards")
        try await shoot(app, "51 blocked pipeline", with: "Blocked")
        press(app, "Skip…")
        try await shoot(app, "52 skip a step", with: "Goes on with")
    }

    @MainActor func testWaitingAndPaused() async throws {
        let app = launch()
        open(app, "Write a banner for the sale")
        try await shoot(app, "53 paused after a failure", with: "Paused after a failure")
        press(app, "Go on…")
        try await shoot(app, "53 go on after a failure", with: "It goes on where it stopped")
        app.terminate()

        let again = launch()
        show(again, list: "Board")
        open(again, "Send the newsletter on Mondays")
        try await shoot(again, "54 waits in line", with: "Waits in line")
    }

    @MainActor func testFilesAndAStep() async throws {
        let app = launch()
        show(app, list: "Board")
        open(app, "Keep the cart for a week")
        press(app, "Task actions")
        app.buttons["Details"].tap()
        press(app, "cart.md")
        try await shoot(app, "55 file from an agent", with: "# Move the login")
        app.terminate()

        let again = launch()
        open(again, "One page checkout")
        open(again, "Test")
        try await shoot(again, "56 what a step handed on", with: "Handoff")
    }

    @MainActor func testWhatTheOrchestratorAsks() async throws {
        let app = launch()
        open(app, "Open a pull request: Find posts by tag")
        try await shoot(app, "57 what the orchestrator wants to do", with: "The orchestrator wants to")
        app.buttons["Close"].tap()
        open(app, "Read 2 texts from outside that you may trust")
        try await shoot(app, "58 texts from outside", with: "Issue 12")
        press(app, "Trust it…")
        try await shoot(app, "59 trust a text", with: "Written by")
    }

    @MainActor func testTheRestOfAProject() async throws {
        let app = launch()
        show(app, list: "Projects")
        let settings = app.buttons.matching(identifier: "Settings of the project")
        XCTAssertTrue(settings.firstMatch.waitForExistence(timeout: 20))
        settings.element(boundBy: settings.count - 1).tap()
        try await shoot(app, "60 project settings", with: "Folders")
        for part in 1...3 {
            app.swipeUp()
            try await Task.sleep(for: .seconds(1))
            keep("60 project settings, part \(part + 1)")
        }
        app.terminate()

        let again = launch()
        show(again, list: "Projects")
        let blog = again.buttons.matching(identifier: "Settings of the project").firstMatch
        XCTAssertTrue(blog.waitForExistence(timeout: 20))
        blog.tap()
        press(again, "Write a note")
        try await shoot(again, "61 note", with: "New note")
        again.buttons["Close"].firstMatch.tap()
        press(again, "Who leads")
        try await shoot(again, "62 who leads", with: "Account")
    }

    @MainActor func testPipelinesAndAgents() async throws {
        let app = launch()
        show(app, list: "Projects")
        press(app, "Pipelines")
        try await shoot(app, "63 pipelines", with: "Build, test, release")
        open(app, "Build, test, release")
        open(app, "Test")
        app.swipeUp()
        try await shoot(app, "64 rest of a step", with: "Helpers")
        app.terminate()

        let again = launch()
        show(again, list: "Projects")
        press(again, "Agents")
        try await shoot(again, "65 Agents", with: "Tester")
        open(again, "Tester")
        XCTAssertTrue(again.staticTexts["Instructions"].waitForExistence(timeout: 20))
        again.swipeUp()
        try await shoot(again, "66 rest of an Agent", with: "Skills")
    }

    @MainActor func testAccountsAndTheLock() async throws {
        let app = launch()
        show(app, list: "Projects")
        press(app, "Coding agents")
        try await shoot(app, "67 coding agents", with: "New work")
        app.terminate()

        app.launchArguments = ["-still", "-clean", "-locked"]
        app.launch()
        try await shoot(app, "68 locked", with: "Agetor is locked")
    }

    /// On a simulator that was set to dark before.
    @MainActor func testDark() async throws {
        let app = launch()
        try await shoot(app, "69 dark inbox", with: "Needs you")
        open(app, "Show when an order arrives")
        try await shoot(app, "69 dark task", with: "Asks you")
        app.terminate()

        let again = launch()
        show(again, list: "Projects")
        try await shoot(again, "69 dark projects", with: "Chat with the orchestrator")
    }

    /// Where there is room for the list and the task.
    @MainActor func testSideBySide() async throws {
        let app = launch()
        open(app, "Show when an order arrives")
        try await shoot(app, "80 inbox and a task", with: "Asks you")
        show(app, list: "Projects")
        let chat = app.buttons.matching(identifier: "Chat with the orchestrator")
        XCTAssertTrue(chat.firstMatch.waitForExistence(timeout: 20))
        chat.element(boundBy: chat.count - 1).tap()
        try await shoot(app, "81 projects and the orchestrator", with: "For the sizes")
        let settings = app.buttons.matching(identifier: "Settings of the project")
        settings.element(boundBy: settings.count - 1).tap()
        try await shoot(app, "82 project settings", with: "Notes")
        app.buttons["Close"].firstMatch.tap()
        show(app, list: "Board")
        // A swipe goes to the middle of the screen, where the chat is. The list is on the left.
        for _ in 0..<5 where !app.staticTexts["One page checkout"].waitForExistence(timeout: 2) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.7)).press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.4)))
        }
        open(app, "One page checkout")
        try await shoot(app, "83 board and a pipeline", with: "Waits for your review")
    }
}
