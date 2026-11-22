import CallKit
import PushKit
import UIKit
import WebKit

private let platformHost = "emtidad-alelm.onrender.com"

@main
final class AppDelegate: UIResponder, UIApplicationDelegate, PKPushRegistryDelegate, CXProviderDelegate {
    var window: UIWindow?
    private let platform = PlatformViewController()
    private var registry: PKPushRegistry?
    private lazy var provider: CXProvider = {
        let configuration = CXProviderConfiguration()
        configuration.supportsVideo = true
        configuration.maximumCallsPerCallGroup = 1
        configuration.maximumCallGroups = 1
        configuration.includesCallsInRecents = false
        configuration.supportedHandleTypes = [.generic]
        return CXProvider(configuration: configuration)
    }()

    private struct Invitation {
        let lessonURL: URL
        let deadline: DispatchWorkItem
        let backgroundTask: UIBackgroundTaskIdentifier
    }
    private var ringing: [UUID: Invitation] = [:]

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        self.window = window
        window.rootViewController = platform
        window.makeKeyAndVisible()
        provider.setDelegate(self, queue: .main)
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
        self.registry = registry
        return true
    }

    func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        platform.callToken = credentials.token.map { String(format: "%02x", $0) }.joined()
    }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        if type == .voIP { platform.callToken = "" }
    }

    func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload,
                      for type: PKPushType, completion: @escaping () -> Void) {
        guard type == .voIP else { completion(); return }
        let data = payload.dictionaryPayload
        let id = (data["id"] as? String).flatMap(UUID.init(uuidString:)) ?? UUID()
        let caller = (data["caller"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "امتداد العلم"
        let expires = (data["expiresAt"] as? NSNumber)?.doubleValue ?? 0
        let lessonURL = Self.lessonURL(portal: data["portal"] as? String, booking: data["bookingId"] as? String)

        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: caller)
        update.localizedCallerName = caller
        update.hasVideo = true
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        provider.reportNewIncomingCall(with: id, update: update) { [weak self] error in
            DispatchQueue.main.async {
                defer { completion() }
                guard let self, error == nil else { return }
                let remaining = min(15, expires / 1000 - Date().timeIntervalSince1970)
                guard data["kind"] as? String == "incoming-lesson", let lessonURL, remaining > 0 else {
                    self.provider.reportCall(with: id, endedAt: Date(), reason: .remoteEnded)
                    return
                }
                let deadline = DispatchWorkItem { [weak self] in self?.expire(id) }
                let task = UIApplication.shared.beginBackgroundTask(withName: "Incoming lesson") { [weak self] in
                    self?.expire(id)
                }
                self.ringing[id] = Invitation(lessonURL: lessonURL, deadline: deadline, backgroundTask: task)
                DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: deadline)
            }
        }
    }

    private static func lessonURL(portal: String?, booking: String?) -> URL? {
        guard let portal, ["students", "teachers"].contains(portal), let booking,
              booking.range(of: "^[A-Za-z0-9_-]{1,120}$", options: .regularExpression) != nil else { return nil }
        var url = URLComponents()
        url.scheme = "https"
        url.host = platformHost
        url.path = "/" + portal
        url.queryItems = [.init(name: "view", value: "rooms"), .init(name: "lesson", value: booking), .init(name: "join", value: "1")]
        return url.url
    }

    @discardableResult
    private func clearInvitation(_ id: UUID) -> Invitation? {
        guard let invitation = ringing.removeValue(forKey: id) else { return nil }
        invitation.deadline.cancel()
        if invitation.backgroundTask != .invalid { UIApplication.shared.endBackgroundTask(invitation.backgroundTask) }
        return invitation
    }

    private func expire(_ id: UUID) {
        if clearInvitation(id) != nil { provider.reportCall(with: id, endedAt: Date(), reason: .unanswered) }
    }

    func providerDidReset(_ provider: CXProvider) {
        for id in Array(ringing.keys) { clearInvitation(id) }
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        clearInvitation(action.callUUID)
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        guard let invitation = clearInvitation(action.callUUID) else { action.fail(); return }
        platform.open(invitation.lessonURL)
        action.fulfill()
        // System call UI hands off to the existing WebRTC room, which owns the media session.
        provider.reportCall(with: action.callUUID, endedAt: Date(), reason: .answeredElsewhere)
    }
}

private final class PlatformViewController: UIViewController, WKScriptMessageHandler, WKUIDelegate {
    var callToken = "" { didSet { publishToken() } }
    private var webView: WKWebView!

    override func loadView() {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.add(self, name: "ImtidadNativeCalls")
        configuration.userContentController.addUserScript(WKUserScript(source: """
            if (location.origin === 'https://\(platformHost)') {
                window.ImtidadNativeCalls = window.webkit.messageHandlers.ImtidadNativeCalls;
            }
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.uiDelegate = self
        view = webView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        webView.load(URLRequest(url: URL(string: "https://\(platformHost)/students")!))
    }

    func open(_ url: URL) {
        loadViewIfNeeded()
        webView.load(URLRequest(url: url))
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.host == platformHost, origin.protocol == "https",
              origin.port == 0 || origin.port == 443, message.body as? String == "token" else { return }
        publishToken()
    }

    private func publishToken() {
        guard isViewLoaded, webView.url?.host == platformHost,
              let environment = Bundle.main.object(forInfoDictionaryKey: "AppPushEnvironment") as? String,
              let data = try? JSONSerialization.data(withJSONObject: ["platform": "ios", "token": callToken, "environment": environment]),
              let payload = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("""
            if (location.origin === 'https://\(platformHost)') {
                window.dispatchEvent(new CustomEvent('imtidad-native-call-token', { detail: \(payload) }));
            }
            """, completionHandler: nil)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(frame.isMainFrame && origin.host == platformHost && origin.protocol == "https" &&
            (origin.port == 0 || origin.port == 443) ? .prompt : .deny)
    }
}
