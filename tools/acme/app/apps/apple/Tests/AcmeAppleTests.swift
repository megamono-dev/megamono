import XCTest
@testable import AcmeApple

final class AcmeAppleTests: XCTestCase {
    func testApplicationTitleIsConfigured() {
        XCTAssertFalse(AppFeature.title.isEmpty)
    }

    @MainActor
    func testSaysWhenAServiceIsDown() {
        XCTAssertEqual(ContentView.line("api", nil), "api: not running")
    }

    // These two talk to the real services, so they need to be running:
    // TEST_RUNNER_ACME_API_URL=http://localhost:{{apiPort}} nx run acme-apple:test

    func testReadsTheAPIOverHTTP() async throws {
        try skipUnlessSet("ACME_API_URL")
        let answer = try await API.status()
        XCTAssertEqual(answer, ServiceStatus(service: "api", status: "ok"))
    }

#if os(macOS)
    func testReadsSyncdOverItsSocket() async throws {
        try skipUnlessSet("ACME_SYNCD_SOCKET")
        let answer = try await Syncd.status()
        XCTAssertEqual(answer, ServiceStatus(service: "syncd", status: "ok"))
    }
#endif

    private func skipUnlessSet(_ name: String) throws {
        try XCTSkipIf(
            ProcessInfo.processInfo.environment[name] == nil,
            "Set TEST_RUNNER_\(name) to run this against a running service."
        )
    }
}
