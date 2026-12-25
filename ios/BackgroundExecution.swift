import Foundation

/// Does the work of one try: a request, a plugin call or a task. Used on the jobs' queue, which `done` is
/// called on too.
final class BackgroundExecution {
    private let claimed: BackgroundPendingRun
    private let queue: DispatchQueue
    private var done: ((BackgroundOutcome) -> Void)?
    private var http: BackgroundHttp?
    private var script: BackgroundScript?

    init(_ claimed: BackgroundPendingRun, queue: DispatchQueue, done: @escaping (BackgroundOutcome) -> Void) {
        self.claimed = claimed
        self.queue = queue
        self.done = done
    }

    func start() {
        let action = claimed.action
        switch action["type"] as? String {
        case "request": request()
        case "plugin":
            endLate()
            BackgroundBridge.call(
                action["plugin"] as? String ?? "", action["method"] as? String ?? "",
                payload: action["payload"] as? [String: Any] ?? [:]
            ) { result in
                switch result {
                case .success(let value): self.end(.success(value))
                case .failure(let error): self.end(Self.outcome(of: error))
                }
            }
        default:
            let script = BackgroundScript(claimed) { self.end($0) }
            self.script = script
            script.start()
        }
    }

    /// Stops the work; `done` isn't called any more.
    func stop() {
        done = nil
        http?.stop()
        script?.stop()
    }

    private func end(_ outcome: BackgroundOutcome) {
        queue.async {
            let done = self.done
            self.done = nil
            done?(outcome)
        }
    }

    /// Ends the try when its time is over.
    private func endLate() {
        queue.asyncAfter(deadline: .now() + .milliseconds(Int(claimed.timeoutMs))) { [weak self] in
            guard let self, self.done != nil else { return }
            self.end(.failure("TIMEOUT", "The run took longer than \(self.claimed.timeoutMs / 1000) seconds."))
            self.http?.stop()
        }
    }

    private func request() {
        endLate()
        Self.prepare(claimed) { prepared in
            self.queue.async {
                guard self.done != nil else { return }
                switch prepared {
                case .failure(let error): self.end(.failure(error.code, error.message, retry: error.retry))
                case .success(let (request, secrets)):
                    self.http = BackgroundHttp(request, timeoutMs: self.claimed.timeoutMs, secrets: secrets) { result in
                        switch result {
                        case .success(let response):
                            Self.settle(
                                self.claimed, status: response.status, retryAfter: response.headers["retry-after"],
                                body: response.body, done: self.end)
                        case .failure(let error): self.end(.failure(error.code, error.message, retry: error.retry))
                        }
                    }
                }
            }
        }
    }

    /// The outcome for an error a plugin gave.
    static func outcome(of error: Error) -> BackgroundOutcome {
        let code = (error as? WefterError)?.code ?? "PLUGIN_THREW"
        return .failure(code, error.localizedDescription, retry: code != "NOT_AVAILABLE_IN_BACKGROUND")
    }

    /// Builds a job's request, with its secret headers read from SecureStorage. Also gives the names of those
    /// headers in lower case.
    static func prepare(
        _ claimed: BackgroundPendingRun,
        done: @escaping (Result<(URLRequest, Set<String>), BackgroundHttpError>) -> Void
    ) {
        let action = claimed.action
        guard let url = URL(string: action["url"] as? String ?? "") else {
            return done(.failure(BackgroundHttpError(code: "INVALID_URL", message: "The address is not valid.", retry: false)))
        }
        var request = URLRequest(url: url)
        request.httpMethod = action["method"] as? String ?? "GET"
        request.httpBody = (action["body"] as? String).map { Data($0.utf8) }
        request.setValue(claimed.runId, forHTTPHeaderField: "Idempotency-Key")
        var wanted: [(name: String, key: String, prefix: String)] = []
        for (name, value) in action["headers"] as? [String: Any] ?? [:] {
            if let text = value as? String {
                request.setValue(text, forHTTPHeaderField: name)
            } else if let secret = value as? [String: Any], let key = secret["secret"] as? String {
                wanted.append((name, key, secret["prefix"] as? String ?? ""))
            }
        }
        let secrets = Set(wanted.map { $0.name.lowercased() })

        func next() {
            guard let header = wanted.popLast() else { return done(.success((request, secrets))) }
            BackgroundBridge.call("secure-storage", "get", payload: ["key": header.key]) { result in
                guard case .success(let answer) = result, let value = (answer as? [String: Any])?["value"] as? String else {
                    return done(.failure(BackgroundHttpError(
                        code: "SECRET_UNAVAILABLE",
                        message: "SecureStorage has no readable \"\(header.key)\" for the header \"\(header.name)\".")))
                }
                request.setValue(header.prefix + value, forHTTPHeaderField: header.name)
                next()
            }
        }
        next()
    }

    /// Turns an answer into an outcome, saving its body first when the job asks for that.
    static func settle(
        _ claimed: BackgroundPendingRun, status: Int, retryAfter: String?, body: Data,
        done: @escaping (BackgroundOutcome) -> Void
    ) {
        if let failure = BackgroundHttp.failure(status: status, retryAfter: retryAfter) { return done(failure) }
        guard let key = claimed.action["saveTo"] as? String else { return done(.success(status: status)) }
        let payload = ["key": key, "value": String(decoding: body, as: UTF8.self)]
        BackgroundBridge.call("storage", "set", payload: payload) { result in
            switch result {
            case .success: done(.success(status: status))
            case .failure(let error): done(.failure("SAVE_FAILED", error.localizedDescription, status: status))
            }
        }
    }
}
