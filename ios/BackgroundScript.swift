import Foundation
import JavaScriptCore
import Security

/// Runs one task of the app's background script in JavaScriptCore, with no web view. The engine is new for every
/// run and lives on a queue of its own. The script sends JSON messages through `__wefterHost.post` (see
/// `src/protocol.ts`) and gets answers through `__wefterReceive`.
final class BackgroundScript {
    static let file = "wefter-background"
    static var url: URL? { Bundle.main.url(forResource: file, withExtension: "js") }
    private static let graceMs = 1000

    private let claimed: BackgroundPendingRun
    private let done: (BackgroundOutcome) -> Void
    private let queue = DispatchQueue(label: "dev.wefter.background.script")
    /// Decides the end on its own queue, so a script that never gives its queue back still ends in time.
    private let control = DispatchQueue(label: "dev.wefter.background.script.control")
    private var ended = false

    /// Used on `queue` only.
    private var context: JSContext?
    private var timers: [Int: DispatchWorkItem] = [:]
    private var requests: [Int: BackgroundHttp] = [:]
    private var deadline: Int64 = 0

    /// - Parameter done: Called once with how the task ended, unless ``stop()`` came first.
    init(_ claimed: BackgroundPendingRun, done: @escaping (BackgroundOutcome) -> Void) {
        self.claimed = claimed
        self.done = done
    }

    func start() {
        guard let url = Self.url, let code = try? String(contentsOf: url, encoding: .utf8) else {
            return end(.failure("NO_BACKGROUND_SCRIPT", "The app has no background script.", retry: false))
        }
        let timeout = Int(claimed.timeoutMs)
        deadline = Int64(Date().timeIntervalSince1970 * 1000) + claimed.timeoutMs
        queue.async { self.load(code, url) }
        control.asyncAfter(deadline: .now() + .milliseconds(timeout)) { [weak self] in
            // Tells the task to stop, and gives it a moment to put things in order.
            guard let self, !self.ended else { return }
            self.queue.async { self.send(["type": "abort"]) }
            self.control.asyncAfter(deadline: .now() + .milliseconds(Self.graceMs)) {
                self.end(.failure("TIMEOUT", "The task took longer than \(timeout / 1000) seconds."))
            }
        }
    }

    /// Ends the task without a result.
    func stop() { end(nil) }

    private func end(_ outcome: BackgroundOutcome?) {
        control.async {
            guard !self.ended else { return }
            self.ended = true
            self.queue.async {
                self.timers.values.forEach { $0.cancel() }
                self.timers = [:]
                self.requests.values.forEach { $0.stop() }
                self.requests = [:]
                self.context = nil
            }
            if let outcome { self.done(outcome) }
        }
    }

    private func load(_ code: String, _ url: URL) {
        guard let context = JSContext() else {
            return end(.failure("ENGINE_UNAVAILABLE", "JavaScriptCore could not start."))
        }
        self.context = context
        if #available(iOS 16.4, *) {
            #if DEBUG
            context.isInspectable = true
            #endif
        }
        context.name = "Wefter background: \(claimed.jobId)"
        context.exceptionHandler = { [weak self] _, error in
            // Tasks report their own errors; this one happened outside them, in a timer for example.
            self?.log("error", error?.toString() ?? "Unknown error")
        }
        let post: @convention(block) (String) -> Void = { [weak self] text in
            // Later, not now: the script is still running and must not be entered again.
            self?.queue.async {
                guard let message = BackgroundScript.object(text) else { return }
                self?.receive(message)
            }
        }
        let randomBytes: @convention(block) (Int) -> String = { count in
            var bytes = [UInt8](repeating: 0, count: max(0, min(count, 65_536)))
            _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
            return Data(bytes).base64EncodedString()
        }
        let host = JSValue(newObjectIn: context)
        host?.setValue("ios", forProperty: "platform")
        host?.setValue(WefterFiles.environment, forProperty: "environment")
        host?.setValue(post, forProperty: "post")
        host?.setValue(randomBytes, forProperty: "randomBytes")
        context.setObject(host, forKeyedSubscript: "__wefterHost" as NSString)
        context.evaluateScript(code, withSourceURL: url)
        if context.objectForKeyedSubscript("__wefterReceive")?.isUndefined != false {
            end(.failure("SCRIPT_FAILED", "The background script did not start.", retry: false))
        }
    }

    private func send(_ message: [String: Any]) {
        guard let context, let data = try? JSONSerialization.data(withJSONObject: message),
            let text = String(data: data, encoding: .utf8)
        else { return }
        context.objectForKeyedSubscript("__wefterReceive")?.call(withArguments: [text])
    }

    private func receive(_ message: [String: Any]) {
        guard context != nil else { return }
        let id = message["id"] as? Int ?? 0
        switch message["type"] as? String {
        case "ready": run()
        case "call": call(id, message)
        case "fetch": fetch(id, message)
        case "fetchAbort": requests.removeValue(forKey: id)?.stop()
        case "timer":
            let item = DispatchWorkItem { [weak self] in
                self?.timers[id] = nil
                self?.send(["type": "timer", "id": id])
            }
            timers[id] = item
            let ms = min((message["ms"] as? NSNumber)?.doubleValue ?? 0, 2_147_483_647)
            queue.asyncAfter(deadline: .now() + ms / 1000, execute: item)
        case "timerClear": timers.removeValue(forKey: id)?.cancel()
        case "log": log(message["level"] as? String ?? "log", message["message"] as? String ?? "")
        case "event":
            BackgroundJobs.emit("background:event", ["name": message["name"] ?? "", "data": message["data"] ?? NSNull()])
        case "done": end(.success(message["result"]))
        case "failed":
            end(.failure(
                message["code"] as? String ?? "TASK_FAILED", message["message"] as? String ?? "",
                retry: message["retry"] as? Bool ?? true))
        case "crash":
            end(.failure(
                "SCRIPT_FAILED", "The background script failed to load: \(message["message"] as? String ?? "")",
                retry: false))
        default: break
        }
    }

    private func run() {
        send([
            "type": "run",
            "task": claimed.action["task"] ?? "",
            "context": [
                "runId": claimed.runId, "jobId": claimed.jobId, "trigger": claimed.trigger, "attempt": claimed.attempt,
                "data": claimed.action["data"] ?? NSNull(), "event": claimed.run["event"] ?? NSNull(),
                "deadline": deadline,
            ],
        ])
    }

    private func call(_ id: Int, _ message: [String: Any]) {
        let payload = message["payload"] as? [String: Any] ?? [:]
        let plugin = message["plugin"] as? String ?? "", method = message["method"] as? String ?? ""
        BackgroundBridge.call(plugin, method, payload: payload) { [weak self] result in
            var answer: [String: Any] = ["type": "callResult", "id": id]
            switch result {
            case .success(let value):
                answer["ok"] = true
                answer["value"] = value
            case .failure(let error):
                answer["ok"] = false
                answer["code"] = (error as? WefterError)?.code ?? "PLUGIN_THREW"
                answer["message"] = error.localizedDescription
            }
            self?.queue.async { self?.send(answer) }
        }
    }

    private func fetch(_ id: Int, _ message: [String: Any]) {
        guard let url = URL(string: message["url"] as? String ?? "") else {
            return send(["type": "fetchResult", "id": id, "ok": false, "message": "The address is not valid."])
        }
        var request = URLRequest(url: url)
        request.httpMethod = message["method"] as? String ?? "GET"
        for (name, value) in message["headers"] as? [String: String] ?? [:] {
            request.setValue(value, forHTTPHeaderField: name)
        }
        request.httpBody = (message["body"] as? String).flatMap { Data(base64Encoded: $0) }
        let left = max(1, deadline - Int64(Date().timeIntervalSince1970 * 1000))
        requests[id] = BackgroundHttp(request, timeoutMs: left, redirect: message["redirect"] as? String ?? "follow") {
            [weak self] result in
            self?.queue.async {
                guard let self, self.requests.removeValue(forKey: id) != nil else { return }
                switch result {
                case .success(let response):
                    self.send([
                        "type": "fetchResult", "id": id, "ok": true, "status": response.status, "statusText": "",
                        "url": response.url, "headers": response.headers, "body": response.body.base64EncodedString(),
                    ])
                case .failure(let error):
                    self.send(["type": "fetchResult", "id": id, "ok": false, "message": error.message])
                }
            }
        }
    }

    private func log(_ level: String, _ message: String) {
        #if DEBUG
        NSLog("[Wefter] Background %@ [%@] %@", level, claimed.jobId, message)
        BackgroundJobs.emit("background:log", ["jobId": claimed.jobId, "level": level, "message": message])
        #else
        if level == "error" || level == "warn" {
            NSLog("[Wefter] Background %@ [%@] %@", level, claimed.jobId, message)
        }
        #endif
    }

    private static func object(_ text: String) -> [String: Any]? {
        try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
    }
}
