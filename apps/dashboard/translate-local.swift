import Foundation
import Translation

let english = Locale.Language(identifier: "en")
let japanese = Locale.Language(identifier: "ja")
guard await LanguageAvailability().status(from: english, to: japanese) == .installed else {
    FileHandle.standardError.write(Data("Download English and Japanese in Translation Languages first.\n".utf8))
    exit(1)
}
let session = TranslationSession(installedSource: english, target: japanese)
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let texts = try? JSONDecoder().decode([String].self, from: input) else { exit(1) }

func paragraphs(_ text: String) -> [String] {
    var rest = text[...]
    var parts: [String] = []
    while !rest.isEmpty {
        let prefix = rest.prefix(640)
        var end = prefix.endIndex
        if end != text.endIndex {
            if let boundary = prefix.range(of: ". ", options: .backwards) {
                end = boundary.upperBound
            } else if let space = prefix.lastIndex(where: { $0.isWhitespace }) {
                end = prefix.index(after: space)
            }
        }
        let part = rest[..<end].trimmingCharacters(in: .whitespacesAndNewlines)
        if !part.isEmpty { parts.append(part) }
        rest = rest[end...]
    }
    return parts
}

let encoder = JSONEncoder()
for source in texts {
    do {
        var translated: [String] = []
        for part in paragraphs(source) {
            let response = try await session.translate(part)
            translated.append(response.targetText)
        }
        let row = try encoder.encode([source, translated.joined(separator: "\n")])
        FileHandle.standardOutput.write(row + Data([10]))
    } catch {
        continue
    }
}
