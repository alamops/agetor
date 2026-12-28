import Testing

@testable import AgetorCrypto

@Suite struct JSONTests {
    @Test func canonicalVectors() throws {
        let vectors = try Vectors.load("agetor-canonical-json")
        for item in try vectors.list("cases") {
            let bytes = try item.at("input").canonicalBytes()
            let name = try item.text("name")
            #expect(bytes.hex == (try item.text("canonicalHex")), "\(name)")
            #expect(try JSONValue(strict: bytes) == item.at("input"))
        }
        for item in try vectors.list("invalid") {
            #expect(throws: JSONError.self) { try JSONValue(strict: item.stringValue ?? "{}") }
        }
    }

    @Test(arguments: [
        (0.0, "0"), (-0.0, "0"), (1.0, "1"), (-1.5, "-1.5"), (1e21, "1e+21"), (1e20, "100000000000000000000"), (123_456_789_012_345_680_000, "123456789012345680000"),
        (1e-6, "0.000001"), (1e-7, "1e-7"), (1.25e-7, "1.25e-7"), (5e-324, "5e-324"), (1.7976931348623157e308, "1.7976931348623157e+308"),
        (0.1 + 0.2, "0.30000000000000004"), (1_795_560_000_000, "1795560000000"), (9_007_199_254_740_991, "9007199254740991"), (100, "100"), (12.5, "12.5"),
    ])
    func numbersMatchJavaScript(value: Double, expected: String) throws {
        #expect(try ecmaScriptNumber(value) == expected)
    }

    @Test func nonFiniteNumbersAreRefused() {
        #expect(throws: JSONError.self) { try JSONValue.number(.infinity).canonicalBytes() }
        #expect(throws: JSONError.self) { try JSONValue.number(.nan).canonicalBytes() }
    }

    @Test(arguments: [
        "", " ", "{", "[1,]", "{\"a\":1,}", "{\"a\" 1}", "01", "1.", ".5", "+1", "1e", "tru", "nulll", "'a'", "\"\\x\"", "\"\\u12g4\"", "\"a", "\"\n\"", "[1] 2",
        "{\"a\":1,\"a\":2}", "\"\\ud800\"", "\"\\udc00\"", "NaN", "{a:1}",
    ])
    func badJSONIsRefused(text: String) {
        #expect(throws: JSONError.self) { try JSONValue(strict: text) }
    }

    @Test func invalidUTF8IsRefused() {
        #expect(throws: JSONError.self) { try JSONValue(strict: [0x22, 0xc3, 0x28, 0x22]) }
        #expect(throws: JSONError.self) { try JSONValue(strict: [0x22, 0xc0, 0x80, 0x22]) }
    }

    @Test func deepNestingIsRefusedNotACrash() {
        let deep = String(repeating: "[", count: 100_000)
        #expect(throws: JSONError.self) { try JSONValue(strict: deep) }
        #expect(throws: JSONError.self) { try JSONValue(content: deep) }
    }

    @Test func escapesAndSurrogates() throws {
        #expect(try JSONValue(strict: "\"\\ud83d\\ude00\\u00e9\\/\"") == "😀é/")
        #expect(try JSONValue(content: "\"cut \\ud83d\"") == "cut \u{fffd}")
        #expect(try JSONValue(content: "\"\\ud83d\\u0041\"") == "\u{fffd}A")
    }

    /// Swift calls these two keys equal; the core does not.
    @Test func keysCompareByBytes() throws {
        let value = try JSONValue(strict: "{\"\\u00e9\":1,\"e\\u0301\":2}")
        #expect(value.objectValue?.count == 2)
        #expect(value["\u{e9}"] == 1)
        #expect(value["e\u{301}"] == 2)
    }

    /// An agent chooses the keys of a tool's input. Keys alike for longer than a hash looks at must not make reading them slow.
    @Test(.timeLimit(.minutes(1))) func manyKeysWithALongCommonStartReadQuickly() throws {
        let prefix = String(repeating: "/folder", count: 20)
        let text = "{" + (0..<60_000).map { "\"\(prefix)\($0)\":1" }.joined(separator: ",") + "}"
        #expect(try JSONValue(content: text).objectValue?.count == 60_000)
    }

    @Test func randomBytesNeverCrashTheParser() {
        let alphabet = Bytes("{}[]\",:\\u0123eE+-.tfn ".utf8) + [0xc3, 0xff, 0x00]
        for _ in 0..<20_000 {
            let bytes = (0..<Int.random(in: 0...40)).map { _ in alphabet.randomElement()! }
            _ = try? JSONValue(strict: bytes)
        }
    }
}
