import Foundation

public struct TreemapTile<Item: Sendable>: Sendable {
    public let item: Item
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double
}

/// Squarified treemap (Bruls, Huizing, van Wijk), as in the web client: areas proportional to
/// size, as near to square as the order allows.
public enum Treemap {
    public static func tiles<Item>(_ items: [Item], size: (Item) -> Int64, width: Double, height: Double) -> [TreemapTile<Item>] {
        let sized = items.map { ($0, Double(size($0))) }.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }
        let total = sized.reduce(0) { $0 + $1.1 }
        guard total > 0, width > 0, height > 0 else { return [] }
        let areas = sized.map { $0.1 * width * height / total }

        func worst(_ largest: Double, _ smallest: Double, _ sum: Double, _ side: Double) -> Double {
            max(side * side * largest / (sum * sum), sum * sum / (side * side * smallest))
        }

        var tiles: [TreemapTile<Item>] = []
        var (x, y, w, h) = (0.0, 0.0, width, height)
        var i = 0
        while i < sized.count {
            let side = max(min(w, h), .ulpOfOne)
            let first = i
            var sum = areas[i]
            i += 1
            while i < sized.count, worst(areas[first], areas[i], sum + areas[i], side) <= worst(areas[first], areas[i - 1], sum, side) {
                sum += areas[i]
                i += 1
            }
            let thickness = sum / side
            var offset = 0.0
            for n in first..<i {
                let length = areas[n] / thickness
                tiles.append(w >= h
                    ? TreemapTile(item: sized[n].0, x: x, y: y + offset, width: thickness, height: length)
                    : TreemapTile(item: sized[n].0, x: x + offset, y: y, width: length, height: thickness))
                offset += length
            }
            if w >= h { x += thickness; w -= thickness } else { y += thickness; h -= thickness }
        }
        return tiles
    }
}
