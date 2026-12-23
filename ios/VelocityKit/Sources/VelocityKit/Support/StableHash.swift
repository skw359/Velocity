/// A file name for a cache key: the same on every launch, unlike `Hasher`. Not for security.
public enum StableHash {
    public static func hex(_ text: String) -> String {
        ([0xcbf2_9ce4_8422_2325, 0x9ae1_6a3b_2f90_404f] as [UInt64]).map { seed in
            let hash = text.utf8.reduce(seed) { ($0 ^ UInt64($1)) &* 0x0000_0100_0000_01b3 }
            let digits = String(hash, radix: 16)
            return String(repeating: "0", count: 16 - digits.count) + digits
        }.joined()
    }
}

/// Lets a few callers through at a time, in arrival order.
public actor AsyncLimiter {
    private var available: Int
    private var waiting: [CheckedContinuation<Void, Never>] = []

    public init(_ limit: Int) { available = limit }

    public func run<T: Sendable>(_ body: @Sendable () async throws -> T) async throws -> T {
        if available > 0 {
            available -= 1
        } else {
            await withCheckedContinuation { waiting.append($0) }
        }
        defer {
            if waiting.isEmpty { available += 1 } else { waiting.removeFirst().resume() }
        }
        try Task.checkCancellation()
        return try await body()
    }
}
