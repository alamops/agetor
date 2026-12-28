/// Protocol constants. The same values as `packages/remote-protocol/src/constants.ts`.
public enum ProtocolConstants {
    /// The protocol version this app speaks, and the oldest core protocol it accepts.
    public static let version = 1
    public static let minimumVersion = 1

    /// `agetor-remote/1` followed by the core id is the Noise prologue.
    public static let prologuePrefix = "agetor-remote/1"

    static let infoMailbox = "agetor-mailbox/1"
    static let infoPairing = "agetor-pairing/1"
    static let infoPairingCode = "agetor-sas/1"
    static let infoPush = "agetor-push/1"

    public static let maxRelayFrameBytes = 66 * 1024
    public static let maxNoiseMessageBytes = 65535
    public static let aeadTagBytes = 16
    public static let maxNoisePlaintextBytes = maxNoiseMessageBytes - aeadTagBytes

    /// Padding buckets inside the encryption. The last one is the largest plaintext a Noise message holds.
    public static let paddingBuckets = [256, 1024, 4096, 16384, maxNoisePlaintextBytes]

    public static let sessionTagBytes = 8
    public static let mailboxIdBytes = 16
    public static let mailboxKeyBytes = 32

    public static let maxChunksPerMessage = 1024
    public static let maxMessageBytes = 64 * 1024 * 1024
    public static let maxInflightMessages = 16
    public static let chunkRawBytes = 40 * 1024

    public static let rekeyInterval: Duration = .seconds(10 * 60)
    public static let rekeyMessages: UInt64 = 1 << 20
    public static let sessionIdle: Duration = .seconds(15 * 60)
    public static let sessionMax: Duration = .seconds(12 * 60 * 60)
    public static let relayPing: Duration = .seconds(30)

    public static let challengeTTLMilliseconds: Int64 = 120_000
    public static let unlockMaxMilliseconds: Int64 = 10 * 60_000
    public static let deviceNameMax = 40
    public static let pushPadBytes = 1024
    /// `enc (32) ‖ ciphertext (1,024 + 16)`, whatever the title says.
    public static let sealedPushBytes = 32 + pushPadBytes + aeadTagBytes
}
