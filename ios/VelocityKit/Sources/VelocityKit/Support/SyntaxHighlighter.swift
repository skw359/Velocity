/// Just enough lexing to colour code while reading it: comments, strings, numbers, keywords.
/// Offsets are UTF-16, which is what attributed strings use.
public enum SyntaxHighlighter {
    public enum Token: Sendable { case comment, string, number, keyword }

    public struct Span: Equatable, Sendable {
        public let token: Token
        public let start: Int
        public let length: Int
    }

    private struct Rules {
        var line: [[UInt16]] = []
        var block: ([UInt16], [UInt16])?
        var quotes: Set<UInt16> = [34, 39] // " '
        var keywords = true
    }

    private static func units(_ text: String) -> [UInt16] { Array(text.utf16) }

    private static func rules(for ext: String) -> Rules? {
        switch ext {
        case "js", "jsx", "ts", "tsx", "mjs", "go", "kt":
            return Rules(line: [units("//")], block: (units("/*"), units("*/")), quotes: [34, 39, 96])
        case "swift", "java", "c", "h", "cpp", "hpp", "cc", "cs", "rs", "php", "m", "mm", "scss":
            return Rules(line: [units("//")], block: (units("/*"), units("*/")))
        case "css": return Rules(block: (units("/*"), units("*/")), keywords: false)
        case "py", "sh", "bash", "rb", "ps1", "r", "toml", "yaml", "yml", "conf", "cfg", "ini", "properties":
            return Rules(line: [units("#")])
        case "sql", "lua": return Rules(line: [units("--")], block: (units("/*"), units("*/")))
        case "html", "htm", "xml", "svg": return Rules(block: (units("<!--"), units("-->")), keywords: false)
        case "json": return Rules(quotes: [34])
        default: return nil
        }
    }

    private static let keywords: Set<String> = [
        "abstract", "actor", "and", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default",
        "defer", "del", "do", "done", "elif", "else", "end", "enum", "esac", "except", "export", "extends", "extension", "extern",
        "false", "False", "fi", "final", "finally", "fn", "for", "from", "func", "function", "go", "guard", "if", "impl", "implements",
        "import", "in", "init", "interface", "is", "lambda", "let", "loop", "match", "mod", "mut", "namespace", "new", "nil", "None",
        "not", "null", "of", "or", "package", "pass", "private", "protected", "protocol", "pub", "public", "raise", "return", "self",
        "Self", "SELECT", "FROM", "WHERE", "INSERT", "UPDATE", "DELETE", "static", "struct", "super", "switch", "then", "this", "throw",
        "throws", "trait", "true", "True", "try", "type", "typeof", "undefined", "use", "using", "val", "var", "void", "where", "while",
        "with", "yield", "int", "float", "double", "bool", "char", "long", "unsigned", "string", "String",
    ]

    public static func spans(in text: String, fileExtension: String) -> [Span] {
        guard let rules = rules(for: fileExtension) else { return [] }
        let source = Array(text.utf16)
        var spans: [Span] = []
        var i = 0

        func matches(_ pattern: [UInt16], at position: Int) -> Bool {
            position + pattern.count <= source.count && pattern.indices.allSatisfy { source[position + $0] == pattern[$0] }
        }
        func isWord(_ c: UInt16) -> Bool { (48...57).contains(c) || (65...90).contains(c) || (97...122).contains(c) || c == 95 || c > 127 }
        func emit(_ token: Token, to end: Int) {
            spans.append(Span(token: token, start: i, length: end - i))
            i = end
        }

        while i < source.count {
            let c = source[i]
            if rules.line.contains(where: { matches($0, at: i) }) {
                var end = i
                while end < source.count, source[end] != 10 { end += 1 }
                emit(.comment, to: end)
            } else if let block = rules.block, matches(block.0, at: i) {
                var end = i + block.0.count
                while end < source.count, !matches(block.1, at: end) { end += 1 }
                emit(.comment, to: min(source.count, end + block.1.count))
            } else if rules.quotes.contains(c) {
                var end = i + 1
                // Only a backtick string runs over lines; an apostrophe in prose shouldn't colour the rest.
                while end < source.count, source[end] != c, c == 96 || source[end] != 10 { end += source[end] == 92 ? 2 : 1 }
                emit(.string, to: min(source.count, end + 1))
            } else if isWord(c) {
                var end = i
                while end < source.count, isWord(source[end]) || (source[end] == 46 && (48...57).contains(c)) { end += 1 }
                if (48...57).contains(c) {
                    emit(.number, to: end)
                } else if rules.keywords, end - i <= 12, keywords.contains(String(decoding: source[i..<end], as: UTF16.self)) {
                    emit(.keyword, to: end)
                } else {
                    i = end
                }
            } else {
                i += 1
            }
        }
        return spans
    }
}
