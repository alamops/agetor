import CryptoKit
import Foundation

/// ES256 (ECDSA over P-256 with SHA-256): raw `r ‖ s` signatures of 64 bytes and uncompressed public keys of 65 bytes. High-S and
/// low-S signatures both verify, as in the core: the Secure Enclave produces either.
public enum ES256 {
    public static func verify(publicKey: Bytes, message: Bytes, signature: Bytes) -> Bool {
        guard publicKey.count == 65, publicKey[0] == 4, signature.count == 64,
            let key = try? P256.Signing.PublicKey(x963Representation: publicKey),
            let parsed = try? P256.Signing.ECDSASignature(rawRepresentation: signature)
        else { return false }
        return key.isValidSignature(parsed, for: message)
    }
}
