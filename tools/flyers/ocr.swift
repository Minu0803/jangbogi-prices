import AppKit
import PDFKit
import Vision

struct Line: Encodable {
    let text: String
    let x, y, w, h: Double
    let confidence: Float
}

func read(_ cg: CGImage, rect: CGRect, languages: [String]) throws -> [Line] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = languages
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: cg).perform([request])
    return (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        return Line(text: candidate.string, x: rect.minX + box.minX * rect.width,
                    y: rect.minY + (1 - box.maxY) * rect.height,
                    w: box.width * rect.width, h: box.height * rect.height, confidence: candidate.confidence)
    }
}

if CommandLine.arguments[1] == "--images" {
    let readings = try CommandLine.arguments.dropFirst(2).map { path -> [Line] in
        guard let image = NSImage(contentsOfFile: path),
              let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return try read(cg, rect: CGRect(x: 0, y: 0, width: 1, height: 1), languages: ["ko-KR", "en-US"])
    }
    FileHandle.standardOutput.write(try JSONEncoder().encode(readings))
    exit(0)
}

let url = URL(fileURLWithPath: CommandLine.arguments[1])
var pages = [[[Line]]]()
if url.pathExtension == "pdf", let pdf = PDFDocument(url: url) {
    for i in 0..<pdf.pageCount {
        guard let page = pdf.page(at: i) else { throw CocoaError(.fileReadCorruptFile) }
        let image = page.thumbnail(of: NSSize(width: 4200, height: 5200), for: .mediaBox)
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let full = CGRect(x: 0, y: 0, width: 1, height: 1)
        let original = try read(cg, rect: full, languages: ["ko-KR", "en-US"])
        var lines = [Line]()
        var numeric = [Line]()
        for y in [0.0, 0.45] {
            for x in [0.0, 0.48] {
                let rect = CGRect(x: x, y: y, width: 0.52, height: 0.55)
                let pixels = rect.applying(CGAffineTransform(scaleX: CGFloat(cg.width), y: CGFloat(cg.height)))
                guard let tile = cg.cropping(to: pixels) else { throw CocoaError(.fileReadCorruptFile) }
                numeric += try read(tile, rect: rect, languages: ["en-US"])
                lines += try read(tile, rect: rect, languages: ["ko-KR", "en-US"])
            }
        }
        pages.append([original, lines, numeric])
    }
} else {
    throw CocoaError(.fileReadCorruptFile)
}
FileHandle.standardOutput.write(try JSONEncoder().encode(pages))
