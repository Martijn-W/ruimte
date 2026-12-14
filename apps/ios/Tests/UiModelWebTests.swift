import UIKit
import WebKit
import XCTest

@testable import Ruimte

@MainActor final class UiModelWebTests: XCTestCase {
    func testThePageSchemeServesThePageItsScriptAndTheModelAndNothingElse() throws {
        let model = Data([1, 2, 3])
        let scheme = UiModelPageScheme(model: model, mime: UiModelWebView.mime)
        let page = try XCTUnwrap(scheme.answer(UiModelPageScheme.pageURL(dark: true)))
        XCTAssertEqual(page.response.value(forHTTPHeaderField: "Content-Type"), "text/html; charset=utf-8")
        let policy = try XCTUnwrap(page.response.value(forHTTPHeaderField: "Content-Security-Policy"))
        XCTAssertTrue(policy.contains("default-src 'none'"), policy)
        XCTAssertTrue(String(decoding: page.data, as: UTF8.self).contains("viewer.js"))
        let script = try XCTUnwrap(scheme.answer(URL(string: "ruimte-model://viewer/viewer.js")))
        XCTAssertGreaterThan(script.data.count, 100_000)
        let served = try XCTUnwrap(scheme.answer(URL(string: "ruimte-model://viewer/model")))
        XCTAssertEqual(served.data, model)
        XCTAssertEqual(served.response.value(forHTTPHeaderField: "Content-Type"), "model/gltf-binary")
        XCTAssertNil(scheme.answer(URL(string: "ruimte-model://viewer/other")))
        XCTAssertNil(scheme.answer(URL(string: "ruimte-model://elsewhere/model")))
        XCTAssertNil(scheme.answer(URL(string: "https://example.com/model")))
        XCTAssertNil(scheme.answer(nil))
        XCTAssertTrue(UiModelPageScheme.isPage(UiModelPageScheme.pageURL(dark: false)))
        XCTAssertFalse(UiModelPageScheme.isPage(URL(string: "ruimte-model://viewer/model")))
        XCTAssertFalse(UiModelPageScheme.isPage(URL(string: "https://example.com/")))
    }

    func testAReportIsReadFromWhatThePagePosts() {
        XCTAssertEqual(UiModelReport.of(["kind": "ready", "animated": true]), .ready(animated: true))
        XCTAssertEqual(UiModelReport.of(["kind": "ready"]), .ready(animated: false))
        XCTAssertEqual(UiModelReport.of(["kind": "failed", "reason": "No scene"]), .failed)
        XCTAssertNil(UiModelReport.of(["kind": "other"]))
        XCTAssertNil(UiModelReport.of("ready"))
    }

    func testTheViewerDrawsABinaryGltfAndRefusesOtherBytes() async throws {
        let drawn = try await report(for: Self.triangle())
        XCTAssertEqual(drawn, .ready(animated: false))
        let refused = try await report(for: Data("no model".utf8))
        XCTAssertEqual(refused, .failed)
    }

    private func report(for model: Data) async throws -> UiModelReport? {
        let reported = expectation(description: "The page reports its model")
        reported.assertForOverFulfill = false
        var report: UiModelReport?
        let coordinator = UiModelWebView.Coordinator { answer in
            report = report ?? answer
            reported.fulfill()
        }
        let view = UiModelWebView.webView(model: model, dark: false, coordinator: coordinator)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 360, height: 800)
        view.frame = CGRect(x: 0, y: 0, width: 360, height: 320)
        window.addSubview(view)
        window.isHidden = false
        defer { window.isHidden = true }
        await fulfillment(of: [reported], timeout: 30)
        return report
    }

    /// One triangle as a binary glTF: the header, the JSON chunk padded with spaces and the positions.
    private static func triangle() -> Data {
        var json = Data(
            """
            {"asset":{"version":"2.0"},"scene":0,"scenes":[{"nodes":[0]}],"nodes":[{"mesh":0}],\
            "meshes":[{"primitives":[{"attributes":{"POSITION":0}}]}],"buffers":[{"byteLength":36}],\
            "bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":36}],\
            "accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[0,0,0],"max":[1,1,0]}]}
            """.utf8)
        while json.count % 4 != 0 { json.append(0x20) }
        let positions: [Float32] = [0, 0, 0, 1, 0, 0, 0, 1, 0]
        let binary = positions.withUnsafeBufferPointer { Data(buffer: $0) }
        func word(_ value: Int) -> Data { withUnsafeBytes(of: UInt32(value).littleEndian) { Data($0) } }
        var glb = Data("glTF".utf8) + word(2) + word(12 + 8 + json.count + 8 + binary.count)
        glb += word(json.count) + Data("JSON".utf8) + json
        glb += word(binary.count) + Data("BIN\0".utf8) + binary
        return glb
    }
}
