import AgetorCrypto
import Foundation
import Synchronization
import Testing

@testable import AgetorSession

@Suite struct PushGatewayTests {
    private static let address = "https://push.example.test"
    private let token = PushToken(bytes: Bytes((0..<32).map { UInt8(150 + $0) }), environment: .production)

    /// What the gateway's own tests sign and send, byte for byte.
    @Test func signsAsTheContractSays() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../../packages/remote-protocol/vectors/agetor-push-gateway.json")
        let vectors = try JSONValue(content: String(decoding: Data(contentsOf: file), as: UTF8.self))
        let key = try Bytes(hex: try #require(vectors["sendKey"]?.stringValue))
        let gateway = PushGateway(address: Self.address)
        var seen = 0
        for vector in vectors["requests"]?.arrayValue ?? [] where vector["method"] != "POST" {
            let method = try #require(vector["method"]?.stringValue)
            let expected = try #require(vector["body"]?.stringValue)
            let body = try JSONValue(content: expected)
            let stamp = PushGateway.Stamp(
                now: Date(timeIntervalSince1970: Double(try #require(body["ts"]?.intValue)) / 1000), nonce: try Bytes(hex: try #require(body["nonce"]?.stringValue)))
            let request = try gateway.make(
                method, try #require(body["push_ref"]?.stringValue), key, method == "PUT" ? token.fields : [:], stamp)
            #expect(request.url?.absoluteString == vector["url"]?.stringValue)
            #expect(request.httpMethod == method)
            #expect(request.httpBody.map { String(decoding: $0, as: UTF8.self) } == expected)
            #expect(request.value(forHTTPHeaderField: "x-agetor-mac") == vector["mac"]?.stringValue)
            seen += 1
        }
        #expect(seen == 2)
    }

    @Test func registersAndReadsWhatComesBack() async throws {
        let sent = Mutex<[URLRequest]>([])
        let good = #"{"push_ref":"\#(String(repeating: "ab", count: 16))","send_key":"\#(String(repeating: "cd", count: 32))"}"#
        let gateway = PushGateway(address: Self.address) { request in
            sent.withLock { $0.append(request) }
            return (Data(good.utf8), 201)
        }
        let (reference, key) = try await gateway.register(token)
        #expect(reference == String(repeating: "ab", count: 16) && key == Bytes(repeating: 0xcd, count: 32))
        let request = try #require(sent.withLock { $0.first })
        #expect(request.url?.path == "/v1/register" && request.httpMethod == "POST")
        #expect(
            request.httpBody.map { String(decoding: $0, as: UTF8.self) }
                == #"{"environment":"production","platform":"ios","token":"\#(token.bytes.hex)"}"#)

        for bad in ["{}", #"{"push_ref":"../x","send_key":"\#(String(repeating: "cd", count: 32))"}"#] {
            let gateway = PushGateway(address: Self.address) { _ in (Data(bad.utf8), 201) }
            await #expect(throws: PushGateway.Failure.refused(201)) { try await gateway.register(token) }
        }
    }

    @Test(arguments: [(410, PushGateway.Failure.gone), (429, .later), (503, .later), (401, .refused(401)), (0, .refused(0))])
    func saysWhyNot(status: Int, failure: PushGateway.Failure) async {
        let gateway = PushGateway(address: Self.address) { _ in (Data(), status) }
        await #expect(throws: failure) { try await gateway.unregister("00", sendKey: [1]) }
    }
}
