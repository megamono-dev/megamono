import SwiftUI

/// What every Acme service answers when asked how it is.
struct ServiceStatus: Decodable, Equatable, Sendable {
    let service: String
    let status: String
}

enum AppFeature {
    static let title = "Acme"
}

/// The API, over HTTP.
enum API {
    static let url =
        ProcessInfo.processInfo.environment["ACME_API_URL"] ?? "http://localhost:{{apiPort}}"

    static func status() async throws -> ServiceStatus {
        guard let endpoint = URL(string: "\(url)/api/status") else { throw URLError(.badURL) }
        let (data, _) = try await URLSession.shared.data(from: endpoint)
        return try JSONDecoder().decode(ServiceStatus.self, from: data)
    }
}

#if os(macOS)
import Network

/// syncd, over a local socket. Only the Mac app has a daemon to talk to.
enum Syncd {
    static let socket =
        ProcessInfo.processInfo.environment["ACME_SYNCD_SOCKET"]
        ?? NSTemporaryDirectory() + "acme-syncd.sock"

    static func status() async throws -> ServiceStatus {
        let connection = NWConnection(to: .unix(path: socket), using: .tcp)
        defer { connection.cancel() }
        connection.stateUpdateHandler = { state in
            // With no daemon the connection waits forever, so stop there.
            if case .waiting = state { connection.cancel() }
        }
        connection.start(queue: .global())
        connection.send(content: Data("status\n".utf8), completion: .idempotent)
        let data: Data = try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, error in
                continuation.resume(with: Result {
                    if let error { throw error }
                    return data ?? Data()
                })
            }
        }
        return try JSONDecoder().decode(ServiceStatus.self, from: data)
    }
}
#endif

struct ContentView: View {
    @State private var lines: [String] = []

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "shippingbox").font(.largeTitle)
            Text(AppFeature.title).font(.title)
            ForEach(lines, id: \.self) { Text($0) }
        }
        .padding()
        .task { lines = await Self.check() }
#if os(macOS)
        .frame(minWidth: 420, minHeight: 280)
#endif
    }

    static func check() async -> [String] {
        var lines = [line("api", try? await API.status())]
#if os(macOS)
        lines.append(line("syncd", try? await Syncd.status()))
#endif
        return lines
    }

    static func line(_ service: String, _ answer: ServiceStatus?) -> String {
        "\(service): \(answer?.status ?? "not running")"
    }
}
