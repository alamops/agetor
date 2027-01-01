import XCTest

/// Goes through the app in its demo, and keeps a picture of every screen.
final class DemoTests: AppTestCase {
    @MainActor private func launch(_ more: String...) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-still", "-demo"] + more
        app.launch()
        // The first of them: on a small phone, or with large text, the rest is not made yet.
        XCTAssertTrue(app.staticTexts["Show when an order arrives"].waitForExistence(timeout: 60))
        return app
    }

    /// Opens a task of the inbox. A row can lie under the dock or under the line that says that this is a demo, which would get the tap.
    @MainActor private func visit(_ title: String, in app: XCUIApplication) {
        let row = app.staticTexts[title]
        XCTAssertTrue(scroll(app, to: row))
        for _ in 0..<3 where row.frame.maxY > dock(app, "Inbox").frame.minY { app.swipeUp() }
        let leave = app.buttons["Leave"]
        for _ in 0..<3 where leave.exists && row.frame.midY < leave.frame.maxY + 30 {
            let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: 90)), withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        row.tap()
    }

    /// The button isn't in a navigation bar on every phone.
    @MainActor private func back(_ app: XCUIApplication) {
        let button = app.buttons["BackButton"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        button.tap()
    }

    @MainActor func testAPlanIsApprovedAfterReadingIt() {
        let app = launch()
        keep("1 inbox")
        visit("Sign in with passkeys", in: app)
        let approve = app.buttons["Approve…"]
        XCTAssertTrue(approve.waitForExistence(timeout: 20))
        keep("2 task with a plan")
        approve.tap()
        let yes = app.buttons["Approve"]
        XCTAssertTrue(yes.waitForExistence(timeout: 20))
        keep("3 plan")
        XCTAssertFalse(yes.isEnabled, "its end was not on screen yet")
        for _ in 0..<6 where !yes.isEnabled { app.swipeUp() }
        keep("4 end of the plan")
        XCTAssertTrue(yes.isEnabled)
        yes.tap()
        XCTAssertTrue(app.staticTexts["Thanks. I'm going on with that."].waitForExistence(timeout: 20))
        keep("5 approved")
    }

    @MainActor func testAQuestionIsAnsweredAndAMessageSent() {
        let app = launch()
        visit("Show when an order arrives", in: app)
        let option = app.buttons.containing(.staticText, identifier: "Full date").firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 20))
        option.tap()
        keep("6 question")
        app.buttons["Send the answer"].tap()
        XCTAssertTrue(app.staticTexts["Thanks. I'm going on with that."].waitForExistence(timeout: 20))
        let field = app.textFields["Write to the agent"].exists ? app.textFields["Write to the agent"] : app.textViews["Write to the agent"]
        field.tap()
        field.typeText("Use the short month")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'no agent reads it'")).firstMatch.waitForExistence(timeout: 20))
        keep("7 follow-up")
    }

    /// Sends while it still listens: the last words are written first, and sent.
    @MainActor func testAMessageIsDictated() {
        let app = launch()
        visit("Show when an order arrives", in: app)
        let option = app.buttons.containing(.staticText, identifier: "Full date").firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 20))
        option.tap()
        app.buttons["Send the answer"].tap()
        XCTAssertTrue(app.staticTexts["Thanks. I'm going on with that."].waitForExistence(timeout: 20))
        // The question had a microphone too.
        let microphone = app.buttons["dictate"]
        XCTAssertTrue(microphone.wait(for: \.isHittable, toEqual: true, timeout: 20))
        microphone.tap()
        XCTAssertTrue(app.staticTexts["Listening"].waitForExistence(timeout: 20))
        let send = app.buttons["Send"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        keep("7 dictating")
        send.tap()
        XCTAssertTrue(app.staticTexts["You: Use the short month."].waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts["Listening"].exists)
    }

    @MainActor func testTheOtherScreens() {
        let app = launch()
        visit("One page checkout", in: app)
        XCTAssertTrue(app.buttons["Review the work…"].waitForExistence(timeout: 20))
        keep("8 pipeline")
        app.buttons["Review the work…"].tap()
        XCTAssertTrue(app.buttons["Accept"].waitForExistence(timeout: 20))
        keep("9 review")
        let release = app.buttons.containing(.staticText, identifier: "Release").firstMatch
        XCTAssertTrue(release.waitForExistence(timeout: 20))
        for _ in 0..<6 where !release.isHittable { app.swipeUp() }
        app.swipeUp()
        XCTAssertFalse(app.buttons["Accept"].isEnabled, "nothing was picked yet")
        release.tap()
        XCTAssertTrue(app.buttons["Accept"].isEnabled)
        keep("9 review, what comes next")
        XCTAssertTrue(scrollBack(app, to: app.buttons["Close"]))
        app.buttons["Close"].tap()
        if !dock(app, "Inbox").isHittable { back(app) }
        dock(app, "Board").tap()
        XCTAssertTrue(app.staticTexts["Let people review products"].waitForExistence(timeout: 20))
        keep("10 board")
        XCTAssertTrue(scroll(app, to: app.staticTexts["Keep the cart for a week"]))
        dock(app, "Projects").tap()
        XCTAssertTrue(app.buttons["Stop everything in it"].waitForExistence(timeout: 20))
        keep("11 projects")
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.buttons["Leave the demo"].waitForExistence(timeout: 20))
        keep("12 settings")
        XCTAssertTrue(scroll(app, to: app.staticTexts["Dictation"]))
        XCTAssertTrue(scroll(app, to: app.staticTexts["Versions"]))
    }

    @MainActor private func type(_ text: String, into field: XCUIElement) {
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        field.typeText(text)
    }

    /// A field that grows with its text is a text view to the tests, on some versions of iOS.
    @MainActor private func field(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "(elementType == %d OR elementType == %d) AND (label == %@ OR placeholderValue == %@)",
            XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue, name, name)).firstMatch
    }

    @MainActor func testATaskIsMadeAndRun() {
        let app = launch()
        app.buttons["New"].tap()
        app.buttons["New task"].tap()
        type("Sell socks too", into: field(app, "What should it do?"))
        keep("16 new task")
        let create = app.buttons["Create"]
        XCTAssertTrue(create.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        create.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'no agent works on it'")).firstMatch.waitForExistence(timeout: 30))
        keep("17 the task runs")
        app.buttons["Task actions"].tap()
        XCTAssertTrue(app.buttons["Delete…"].waitForExistence(timeout: 20))
        keep("18 task menu")
        app.buttons["Delete…"].tap()
        XCTAssertTrue(app.buttons["Delete"].waitForExistence(timeout: 20))
        app.buttons["Delete"].tap()
        XCTAssertTrue(app.staticTexts["Sign in with passkeys"].waitForExistence(timeout: 20))
    }

    @MainActor func testTheBrowserOfATask() {
        let app = launch()
        let task = app.staticTexts["Find products by color"]
        XCTAssertTrue(scroll(app, to: task))
        task.tap()
        XCTAssertTrue(app.buttons["Task actions"].waitForExistence(timeout: 20))
        app.buttons["Task actions"].tap()
        XCTAssertTrue(app.buttons["Browser and devices"].waitForExistence(timeout: 20))
        app.buttons["Browser and devices"].tap()
        let page = app.textViews["Picture of Shop: red shoes"]
        XCTAssertTrue(page.waitForExistence(timeout: 20))
        keep("30 browser")
        // The field of the search.
        page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        XCTAssertTrue(app.buttons["Hide the keyboard"].waitForExistence(timeout: 20))
        keep("31 writing in a page")
        app.buttons["Hide the keyboard"].tap()
        app.buttons["Tabs"].tap()
        let device = app.staticTexts["iPhone 17 Pro"].firstMatch
        XCTAssertTrue(device.waitForExistence(timeout: 20))
        keep("32 tabs")
        device.tap()
        XCTAssertTrue(app.textViews["Picture of iPhone 17 Pro"].waitForExistence(timeout: 20))
        keep("33 simulator")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Task actions"].waitForExistence(timeout: 20))
    }

    @MainActor func testTheTerminalOfAProject() {
        let app = launch()
        dock(app, "Projects").tap()
        let open = app.buttons["Terminal"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 20))
        open.tap()
        let terminal = app.descendants(matching: .any)["terminal.pad"]
        XCTAssertTrue(terminal.waitForExistence(timeout: 20))
        func says(_ text: String) {
            let shows = NSPredicate(format: "value CONTAINS %@", text)
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: shows, object: terminal)], timeout: 20), .completed, text)
        }
        says("finds red shoes")
        keep("34 terminal")
        terminal.tap()
        XCTAssertTrue(app.buttons["Hide the keyboard"].waitForExistence(timeout: 20))
        terminal.typeText("git diff\n")
        says("so nothing runs here")
        terminal.typeText("npm run dev")
        app.buttons["Control C"].tap()
        says("npm run dev^C")
        keep("35 typing in a terminal")
        app.buttons["Hide the keyboard"].tap()

        app.buttons["Terminals"].tap()
        XCTAssertTrue(app.buttons["New terminal"].waitForExistence(timeout: 20))
        keep("36 terminals")
        app.buttons["New terminal"].tap()
        app.buttons["Options of the terminal"].tap()
        XCTAssertTrue(app.buttons["Close this terminal…"].waitForExistence(timeout: 20))
        app.buttons["Close this terminal…"].tap()
        XCTAssertTrue(app.buttons["Close Terminal 2"].waitForExistence(timeout: 20))
        app.buttons["Close Terminal 2"].tap()
        says("npm run dev^C")
        app.buttons["Options of the terminal"].tap()
        app.buttons["Select text…"].tap()
        XCTAssertTrue(app.buttons["Copy all"].waitForExistence(timeout: 20))
        keep("37 text of a terminal")
        app.buttons["Done"].tap()
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(dock(app, "Inbox").waitForExistence(timeout: 20))
    }

    @MainActor func testAPreparedTaskIsReadBeforeItRuns() {
        let app = launch()
        let task = app.staticTexts["Say which sizes run small"]
        XCTAssertTrue(scroll(app, to: task))
        task.tap()
        XCTAssertTrue(app.buttons["Read and run…"].waitForExistence(timeout: 20))
        keep("19 prepared task")
        app.buttons["Read and run…"].tap()
        let run = app.buttons["Run it"]
        XCTAssertTrue(run.waitForExistence(timeout: 20))
        for _ in 0..<6 where !run.isEnabled { app.swipeUp() }
        keep("20 what will run")
        run.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'no agent works on it'")).firstMatch.waitForExistence(timeout: 20))
    }

    @MainActor func testAProjectIsSetUp() {
        let app = launch()
        dock(app, "Projects").tap()
        XCTAssertTrue(app.buttons["Settings of the project"].waitForExistence(timeout: 20))
        app.buttons["Settings of the project"].tap()
        XCTAssertTrue(app.staticTexts["Folders"].waitForExistence(timeout: 20))
        keep("21 project settings")
        XCTAssertTrue(scroll(app, to: app.staticTexts["Tasks at once"]))
        keep("22 limits and Git")
        XCTAssertTrue(scroll(app, to: app.buttons["Delete the project…"]))
        XCTAssertTrue(scrollBack(app, to: app.buttons["Close"]))
        app.buttons["Close"].tap()

        app.buttons["New"].tap()
        app.buttons["New project"].tap()
        type("Newsletter", into: field(app, "Name"))
        app.buttons["Add a folder"].tap()
        XCTAssertTrue(app.buttons["Look through the computer"].waitForExistence(timeout: 20))
        app.buttons["Look through the computer"].tap()
        XCTAssertTrue(app.buttons["newsletter"].waitForExistence(timeout: 20))
        keep("23 folders of the computer")
        app.buttons["newsletter"].tap()
        let add = app.buttons["Add this repository"]
        XCTAssertTrue(add.waitForExistence(timeout: 20))
        add.tap()
        XCTAssertTrue(app.buttons["Create"].waitForExistence(timeout: 20))
        keep("24 new project")
        app.buttons["Create"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH 'Tell the orchestrator'")).firstMatch.waitForExistence(timeout: 30))
        keep("25 first chat")

        // Its first answer arrives in parts, and is longer than the screen.
        let hint = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH 'Tell the orchestrator'")).firstMatch
        type("What can you do?", into: field(app, "Write to the orchestrator"))
        XCTAssertTrue(hint.isHittable, "the short chat left the screen when the keyboard came")
        app.buttons["Send"].tap()
        let last = app.staticTexts["What should come first?"]
        XCTAssertTrue(last.waitForExistence(timeout: 20))
        keep("96 first answer")
        XCTAssertTrue(last.isHittable, "the chat didn't go along with the answer")
        XCTAssertLessThan(last.frame.maxY, app.buttons["Send"].frame.minY)
        XCTAssertFalse(app.buttons["Jump to the latest"].exists)
    }

    @MainActor func testAChatOpensWhereItWasLeft() {
        let app = launch("-demo-chat", "messages")
        reopen(app, last: "Message 100", scrolls: 2)
        // It hears of what is new, too.
        type("Is it done?", into: field(app, "Write to the agent"))
        app.buttons["Send"].tap()
        let answer = app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'no agent reads it'")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 20))
        XCTAssertTrue(answer.wait(for: \.isHittable, toEqual: true, timeout: 10))
    }

    /// No row begins or ends on the screen.
    @MainActor func testALongMessageOpensWhereItWasLeft() {
        reopen(launch("-demo-chat", "long"), last: "All of it is written.", scrolls: 2)
    }

    @MainActor func testOlderMessagesComeAboveWhatIsRead() {
        // The first 15 are there at once, and 20 more come with each page.
        let app = launch("-demo-chat", "older")
        reopen(app, last: "Message 100", scrolls: 4)
        XCTAssertFalse(app.staticTexts["Message 1"].exists)
    }

    /// Scrolls up in the long chat of the demo, leaves it, and comes back again and again.
    @MainActor private func reopen(_ app: XCUIApplication, last: String, scrolls: Int) {
        dock(app, "Board").tap()
        visit("Fix the typo on the start page", in: app)
        XCTAssertTrue(app.staticTexts[last].waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts[last].isHittable)
        for _ in 0..<scrolls { app.swipeDown() }
        _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
        for round in 1...3 {
            // They read on in the chat that was opened again, too.
            if round == 2 {
                app.swipeDown()
                _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
            }
            let floor = app.buttons["Send"].frame.minY - 8
            let rows = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Message ' OR label BEGINSWITH 'Part '")).allElementsBoundByIndex
            guard let seen = rows.last(where: { $0.isHittable && $0.frame.maxY < floor }) else { return XCTFail("nothing to find again is on the screen") }
            let (name, start) = (seen.label, seen.frame.minY)
            XCTAssertNotEqual(name, last)
            back(app)
            _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
            visit("Fix the typo on the start page", in: app)
            XCTAssertTrue(app.staticTexts[name].waitForExistence(timeout: 20), name)
            _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
            let now = app.staticTexts[name].frame.minY
            XCTAssertLessThan(abs(now - start), 12, "\(name) is at \(now), and was at \(start)")
        }
        // And whoever left at the end comes back to the end.
        let jump = app.buttons["Jump to the latest"]
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 10))
        back(app)
        _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
        visit("Fix the typo on the start page", in: app)
        XCTAssertTrue(app.staticTexts[last].waitForExistence(timeout: 20))
        _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
        XCTAssertTrue(app.staticTexts[last].isHittable)
        XCTAssertFalse(jump.exists)
    }

    @MainActor func testWhatIsOpenedStaysInPlace() {
        let app = launch("-demo-chat", "command")
        dock(app, "Board").tap()
        visit("Fix the typo on the start page", in: app)
        let command = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Bash'")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 20))
        _ = app.buttons["Nothing"].waitForExistence(timeout: 1)
        let start = command.frame.minY
        for state in ["Open", "Closed"] {
            command.tap()
            _ = app.buttons["Nothing"].waitForExistence(timeout: 2)
            XCTAssertEqual(command.value as? String, state)
            XCTAssertLessThan(abs(command.frame.minY - start), 12, "the \(state) row is at \(command.frame.minY), and was at \(start)")
        }
    }

    @MainActor func testTheWayToTheEndLeavesSendFree() {
        let app = launch("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL")
        visit("Sign in with passkeys", in: app)
        XCTAssertTrue(app.buttons["Approve…"].waitForExistence(timeout: 20))
        let jump = app.buttons["Jump to the latest"]
        for _ in 0..<3 where !jump.exists { app.swipeDown() }
        XCTAssertTrue(jump.waitForExistence(timeout: 10))
        keep("97 jump to the latest")
        XCTAssertLessThanOrEqual(jump.frame.maxY, app.buttons["Send"].frame.minY)
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Approve…"].wait(for: \.isHittable, toEqual: true, timeout: 10))
    }

    @MainActor func testWhoDoesATaskIsChosen() {
        let app = launch()
        dock(app, "Board").tap()
        visit("Fix the typo on the start page", in: app)
        let who = app.buttons["Who does it"]
        XCTAssertTrue(who.waitForExistence(timeout: 20))
        who.tap()
        let account = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Account'")).firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 20))
        account.tap()
        app.buttons["Claude Code"].firstMatch.tap()
        let effort = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Effort'")).firstMatch
        XCTAssertTrue(effort.waitForExistence(timeout: 20))
        keep("98 who does it")
        app.buttons["Save"].tap()
        let new = NSPredicate(format: "value BEGINSWITH 'Claude Code · Opus 5.6 · High'")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: new, object: who)], timeout: 20), .completed, String(describing: who.value))
        keep("99 chosen")
        // The header grew by a line. The short chat under it is still there.
        let last = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH 'Fixed: it says'")).firstMatch
        XCTAssertTrue(last.wait(for: \.isHittable, toEqual: true, timeout: 5), "the chat is out of sight")
    }

    @MainActor func testTheOrchestratorsToolCallsShowWhenAskedFor() {
        let app = launch()
        let call = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'read_task'")).firstMatch
        func show(_ calls: Bool) {
            if !dock(app, "Inbox").isHittable { back(app) }
            app.buttons["Settings"].tap()
            let setting = app.switches["Show the orchestrator's tool calls"]
            XCTAssertTrue(scroll(app, to: setting))
            if calls { keep("95 setting for the tool calls") }
            // A tap on its label does nothing.
            let knob = setting.switches.firstMatch
            (knob.exists ? knob : setting).tap()
            let isSet = NSPredicate(format: "value == %@", calls ? "1" : "0")
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: isSet, object: setting)], timeout: 10), .completed)
            app.buttons["Done"].tap()
            app.buttons["Chat with the orchestrator"].firstMatch.tap()
            XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'For the sizes'")).firstMatch.waitForExistence(timeout: 20))
        }
        dock(app, "Projects").tap()
        app.buttons["Chat with the orchestrator"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'For the sizes'")).firstMatch.waitForExistence(timeout: 20))
        XCTAssertFalse(call.exists)
        keep("94 orchestrator without its tool calls")
        show(true)
        XCTAssertTrue(call.waitForExistence(timeout: 10))
        keep("96 orchestrator with its tool calls")
        show(false)
        XCTAssertFalse(call.exists)
    }

    @MainActor func testPipelinesAgentsAndAccounts() {
        let app = launch()
        dock(app, "Projects").tap()
        XCTAssertTrue(scroll(app, to: app.buttons["Pipelines"]))
        app.buttons["Pipelines"].tap()
        let pipeline = app.staticTexts["Build, test, release"]
        XCTAssertTrue(pipeline.waitForExistence(timeout: 20))
        pipeline.tap()
        XCTAssertTrue(app.staticTexts["Steps"].waitForExistence(timeout: 20))
        keep("26 pipeline")
        XCTAssertTrue(scroll(app, to: app.buttons["Add a step"]))
        app.buttons["Add a step"].tap()
        XCTAssertTrue(app.buttons["Delete the step"].waitForExistence(timeout: 20) || scroll(app, to: app.staticTexts["What comes before"]))
        keep("27 step")
        back(app)
        let save = app.buttons["Save"]
        XCTAssertTrue(save.waitForExistence(timeout: 20))
        XCTAssertTrue(save.isEnabled)
        save.tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 20))
        app.buttons["Done"].tap()

        app.buttons["Agents"].tap()
        XCTAssertTrue(app.staticTexts["Tester"].waitForExistence(timeout: 20))
        app.staticTexts["Tester"].tap()
        XCTAssertTrue(app.staticTexts["Instructions"].waitForExistence(timeout: 20))
        keep("28 Agent")
        app.buttons["Close"].tap()
        app.buttons["Done"].tap()

        XCTAssertTrue(scroll(app, to: app.buttons["Coding agents"]))
        app.buttons["Coding agents"].tap()
        XCTAssertTrue(scroll(app, to: app.switches["New projects have an orchestrator"]))
        keep("29 coding agents")
    }

    /// Nearly the largest text of iOS.
    @MainActor func testLargeText() {
        let app = launch("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL")
        keep("13 inbox, large text")
        visit("Sign in with passkeys", in: app)
        XCTAssertTrue(app.buttons["Approve…"].waitForExistence(timeout: 20))
        keep("14 task, large text")
    }

    @MainActor func testTurningThePhoneKeepsThePlace() {
        let app = launch()
        visit("Sign in with passkeys", in: app)
        XCTAssertTrue(app.buttons["Approve…"].waitForExistence(timeout: 20))
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(app.buttons["Approve…"].waitForExistence(timeout: 20))
        keep("15 on its side")
        XCUIDevice.shared.orientation = .portrait
    }
}
