import XCTest

/// The app against a real Agetor core, over a relay. They run when `src/bun/remote/it/companion-host.ts` starts them.
final class CoreTests: AppTestCase {
    private struct Info: Decodable {
        struct Device: Decodable { let id, level, linkSecret, sessionSecret, approveSecret: String }
        let relay, api, token, workdir, corePub: String
        let devices: [Device]
    }
    private struct Code: Decodable { let qr: String }
    private struct Created: Decodable { let id: String }

    private var host: URL!

    override func setUpWithError() throws {
        continueAfterFailure = false
        guard let address = ProcessInfo.processInfo.environment["AGETOR_TEST_CORE"] else { throw XCTSkip("companion-host.ts starts these") }
        host = try XCTUnwrap(URL(string: address))
    }

    @discardableResult
    private static func ask(_ method: String, _ url: URL, _ body: [String: String]? = nil, token: String? = nil) async throws -> Data {
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertTrue(200..<300 ~= (response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
        return data
    }

    /// From the code on the Mac to a paired Mac on the phone.
    @MainActor func testPairing() async throws {
        let qr = try JSONDecoder().decode(Code.self, from: try await Self.ask("POST", host.appending(path: "pair"))).qr
        let info = try JSONDecoder().decode(Info.self, from: try await Self.ask("GET", host))
        XCTAssertFalse(info.relay.isEmpty)
        let app = XCUIApplication()
        // The code names the relay that this pairing uses, and the app takes no other.
        app.launchArguments = ["-still", "-relay", try Self.relay(in: qr), "-pairing-code", qr]
        app.launch()
        app.buttons["Pair a computer"].tap()
        let pair = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Pair with '")).firstMatch
        XCTAssertTrue(pair.waitForExistence(timeout: 30))
        keep("20 which computer")
        pair.tap()
        let digits = app.staticTexts.matching(NSPredicate(format: "label MATCHES '[0-9]( [0-9]){5}'")).firstMatch
        XCTAssertTrue(digits.waitForExistence(timeout: 30))
        keep("21 code")
        try await Self.ask("POST", host.appending(path: "type"), ["code": digits.label.replacingOccurrences(of: " ", with: ""), "level": "operate"])
        XCTAssertTrue(app.staticTexts["Paired"].waitForExistence(timeout: 30))
        keep("22 done")
        app.buttons["Go to the inbox"].tap()
        XCTAssertTrue(dock(app, "Board").waitForExistence(timeout: 30))
        keep("22 first connection")
    }

    /// Base64url of JSON.
    private static func relay(in qr: String) throws -> String {
        struct Payload: Decodable { let relayUrl: String }
        var text = qr.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        text += String(repeating: "=", count: (4 - text.count % 4) % 4)
        return try JSONDecoder().decode(Payload.self, from: try XCTUnwrap(Data(base64Encoded: text))).relayUrl
    }

    /// A question that a task on the Mac asks is answered on the phone, and the Mac goes on with it.
    @MainActor func testAQuestionFromARealTask() async throws { try await question() }
    @MainActor func testAQuestionChosen() async throws { try await question("-chosen-list") }
    @MainActor private func question(_ more: String...) async throws {
        let info = try JSONDecoder().decode(Info.self, from: try await Self.ask("GET", host))
        let api = try XCTUnwrap(URL(string: info.api))
        // Its row is the only one of the inbox.
        for old in try JSONDecoder().decode([Created].self, from: try await Self.ask("GET", api.appending(path: "tasks"), token: info.token)) {
            try await Self.ask("DELETE", api.appending(path: "tasks/\(old.id)"), token: info.token)
        }
        let title = "Pick a color \(Int.random(in: 1000...9999))"
        let task = [
            "title": title, "prompt": "__agetor_fake_claude_ask__", "agent": "claude-code", "workdir": info.workdir, "isolation": "none",
        ]
        let id = try JSONDecoder().decode(Created.self, from: try await Self.ask("POST", api.appending(path: "tasks"), task, token: info.token)).id
        try await Self.ask("POST", api.appending(path: "tasks/\(id)/start"), token: info.token)

        // The one that may do everything.
        let device = info.devices[2]
        let paired = [
            "id": device.id, "level": device.level, "linkSecret": device.linkSecret, "sessionSecret": device.sessionSecret, "approveSecret": device.approveSecret,
            "corePub": info.corePub,
        ]
        let app = XCUIApplication()
        app.launchArguments = ["-still", "-relay", info.relay, "-device", String(decoding: try JSONEncoder().encode(paired), as: UTF8.self)]
        app.launchArguments += more
        app.launch()
        let row = app.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 60))
        keep("23 inbox of a real computer")
        row.tap()
        let green = app.buttons.containing(.staticText, identifier: "Green").firstMatch
        XCTAssertTrue(green.waitForExistence(timeout: 30))
        green.tap()
        app.buttons["Send the answer"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'ask answer'")).firstMatch.waitForExistence(timeout: 30))
        keep("24 answered")

        // A shell of the Mac, in the folder of the task.
        if more.contains("-chosen-list") {
            XCTAssertTrue(app.buttons["Stop"].waitForNonExistence(timeout: 20))
            try await Task.sleep(for: .seconds(4))
        }
        print("ACTIONS", app.buttons.matching(identifier: "Task actions").allElementsBoundByIndex.map(\.frame))
        app.buttons["Task actions"].tap()
        XCTAssertTrue(app.buttons["Terminal"].waitForExistence(timeout: 20))
        app.buttons["Terminal"].tap()
        let terminal = app.descendants(matching: .any)["terminal.pad"]
        XCTAssertTrue(terminal.waitForExistence(timeout: 30))
        terminal.tap()
        XCTAssertTrue(app.buttons["Hide the keyboard"].waitForExistence(timeout: 20))
        terminal.typeText("ls -la /; echo $((40 + 2)) from the phone\n")
        let shows = NSPredicate(format: "value CONTAINS '42 from the phone' AND value CONTAINS 'usr'")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: shows, object: terminal)], timeout: 30), .completed, String(describing: terminal.value))
        keep("25 terminal of a real computer")
    }

    /// What the demo can't show: a real computer in the settings, the offer of notifications, and a computer that is away.
    @MainActor func testScreensOfAPairedComputer() async throws {
        continueAfterFailure = true
        let info = try JSONDecoder().decode(Info.self, from: try await Self.ask("GET", host))
        let device = info.devices[2]
        var paired = [
            "id": device.id, "level": device.level, "linkSecret": device.linkSecret, "sessionSecret": device.sessionSecret, "approveSecret": device.approveSecret,
            "corePub": info.corePub,
        ]
        let app = XCUIApplication()
        app.launchArguments = ["-still", "-relay", info.relay, "-ask-notifications", "-device", String(decoding: try JSONEncoder().encode(paired), as: UTF8.self)]
        app.launch()
        XCTAssertTrue(app.buttons["Turn on notifications"].waitForExistence(timeout: 60))
        keep("70 offer of notifications")
        app.buttons["Settings"].tap()
        let forget = app.buttons["Forget this computer"]
        XCTAssertTrue(forget.waitForExistence(timeout: 20))
        keep("71 settings with a computer")
        forget.tap()
        XCTAssertTrue(app.buttons["Forget"].waitForExistence(timeout: 20))
        keep("72 forget a computer")
        app.terminate()

        // No computer waits behind another secret.
        paired["linkSecret"] = String(repeating: "0", count: device.linkSecret.count)
        app.launchArguments = ["-still", "-relay", info.relay, "-device", String(decoding: try JSONEncoder().encode(paired), as: UTF8.self)]
        app.launch()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'leave it awake'")).firstMatch.waitForExistence(timeout: 60))
        keep("73 the computer is away")
    }
}
