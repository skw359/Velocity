import Foundation

/// Text fields only: several of the server's routes read `multipart/form-data` and nothing else.
struct MultipartForm {
    let boundary = "velocity-\(UUID().uuidString)"
    private var body = Data()

    init(_ fields: KeyValuePairs<String, String>) {
        for (name, value) in fields {
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n".utf8))
            body.append(Data(value.utf8))
            body.append(Data("\r\n".utf8))
        }
        body.append(Data("--\(boundary)--\r\n".utf8))
    }

    var data: Data { body }
    var contentType: String { "multipart/form-data; boundary=\(boundary)" }
}
