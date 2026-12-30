import AgetorCrypto
import AgetorModels
import CoreGraphics
import Foundation
import ImageIO

/// What the tab shows.
/// `CGImage` never changes, which the compiler isn't told on every system.
public struct LivePicture: @unchecked Sendable {
    public let image: CGImage
    /// In the page's own pixels, or the points of the device. Everything that the user does is said in these.
    public let size: CGSize
}

/// Puts the parts that the Mac sends together to whole pictures, away from the main thread.
actor LiveCanvas {
    private var context: CGContext?

    func clear() { context = nil }

    /// Nil when the part belongs to a picture that this phone doesn't have, or can't be read.
    func draw(_ part: LivePictureMessage, _ bytes: Bytes) -> LivePicture? {
        let (across, down) = (Int(part.across), Int(part.down))
        let isWhole = part.x == 0 && part.y == 0 && part.partWidth == part.across && part.partHeight == part.down
        if isWhole, context?.width != across || context?.height != down {
            context = CGContext(
                data: nil, width: across, height: down, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        }
        guard let context, context.width == across, context.height == down,
            part.x + part.partWidth <= part.across, part.y + part.partHeight <= part.down,
            let image = Self.decode(bytes, atMost: max(Int(part.partWidth), Int(part.partHeight)))
        else { return nil }
        context.interpolationQuality = image.width == Int(part.partWidth) ? .none : .medium
        // It counts from the bottom.
        context.draw(image, in: CGRect(x: Int(part.x), y: down - Int(part.y + part.partHeight), width: Int(part.partWidth), height: Int(part.partHeight)))
        return context.makeImage().map { LivePicture(image: $0, size: CGSize(width: Int(part.width), height: Int(part.height))) }
    }

    /// Only the one format that the Mac sends, and no larger than it says: a small file can hold a very large picture.
    private static func decode(_ bytes: Bytes, atMost side: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(Data(bytes) as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
            CGImageSourceGetType(source) as String? == "org.webmproject.webp",
            let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
            let width = facts[kCGImagePropertyPixelWidth] as? Int, let height = facts[kCGImagePropertyPixelHeight] as? Int, max(width, height) <= side
        else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
    }
}
