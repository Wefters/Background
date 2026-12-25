import Foundation

/// Hands requests to iOS when the app can't wait for them any longer: iOS sends them by itself, even while the
/// app is closed, and wakes the app with the answers. Used on the jobs' queue.
final class BackgroundTransfers: NSObject, URLSessionDownloadDelegate, URLSessionDataDelegate {
    static let identifier = "dev.wefter.background.requests"

    /// Called with a run's id and its answer, or `nil` when iOS gave the request back unsent.
    var onFinished: ((String, (status: Int, retryAfter: String?, body: Data)?, BackgroundHttpError?) -> Void)?
    /// Called when iOS has delivered everything it woke the app for.
    var onDelivered: (() -> Void)?

    private let queue: DispatchQueue
    private let folder: URL
    private var bodies: [Int: Data] = [:]

    init(queue: DispatchQueue, folder: URL) {
        self.queue = queue
        self.folder = folder
    }

    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        config.sessionSendsLaunchEvents = true
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.timeoutIntervalForResource = 24 * 3600
        let delegateQueue = OperationQueue()
        delegateQueue.underlyingQueue = queue
        delegateQueue.maxConcurrentOperationCount = 1
        return URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    }()

    /// Connects to the requests iOS still has, and gives their runs' ids.
    func restore(_ done: @escaping ([String]) -> Void) {
        session.getAllTasks { tasks in
            self.queue.async { done(tasks.compactMap(\.taskDescription)) }
        }
    }

    /// Whether iOS can send a request by itself. It follows redirects without asking, so only the header it
    /// removes for other hosts may be secret.
    static func canTake(_ run: BackgroundPendingRun) -> Bool {
        guard run.action["type"] as? String == "request", run.trigger != BackgroundStore.schedule, !run.charging else {
            return false
        }
        let headers = run.action["headers"] as? [String: Any] ?? [:]
        return headers.allSatisfy { $0.value is String || $0.key.lowercased() == "authorization" }
    }

    func send(_ request: URLRequest, for run: BackgroundPendingRun) throws {
        var request = request
        request.allowsExpensiveNetworkAccess = run.network != "unmetered"
        request.allowsConstrainedNetworkAccess = run.network != "unmetered"
        let task: URLSessionTask
        if let body = request.httpBody {
            // iOS reads the body from a file, as the app may be gone by then.
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try body.write(to: bodyFile(run.runId), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            request.httpBody = nil
            task = session.uploadTask(with: request, fromFile: bodyFile(run.runId))
        } else {
            task = session.downloadTask(with: request)
        }
        task.taskDescription = run.runId
        task.earliestBeginDate = Date(timeIntervalSince1970: Double(run.notBefore) / 1000)
        task.resume()
    }

    /// Cancels the requests whose run `matches` says to; those that haven't been sent at all when `unsent`.
    func cancel(unsent: Bool = false, where matches: @escaping (String) -> Bool = { _ in true }) {
        session.getAllTasks { tasks in
            self.queue.async {
                for task in tasks where matches(task.taskDescription ?? "") {
                    if !unsent || (task.countOfBytesSent == 0 && task.countOfBytesReceived == 0) { task.cancel() }
                }
            }
        }
    }

    private func bodyFile(_ runId: String) -> URL { folder.appendingPathComponent("\(runId).body") }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let body = bodies[dataTask.taskIdentifier] ?? Data()
        if body.count < BackgroundHttp.maxBytes { bodies[dataTask.taskIdentifier] = body + data }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        // The file is gone once this returns.
        bodies[downloadTask.taskIdentifier] = try? Data(contentsOf: location)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let body = bodies.removeValue(forKey: task.taskIdentifier) ?? Data()
        guard let runId = task.taskDescription else { return }
        try? FileManager.default.removeItem(at: bodyFile(runId))
        if let response = task.response as? HTTPURLResponse, error == nil {
            let retryAfter = BackgroundHttp.headers(response)["retry-after"]
            onFinished?(runId, (response.statusCode, retryAfter, body), nil)
        } else if (error as? URLError)?.code == .cancelled {
            onFinished?(runId, nil, nil)
        } else {
            let failure = error.map(BackgroundHttp.describe)
            onFinished?(runId, nil, failure ?? BackgroundHttpError(code: "NETWORK_ERROR", message: "The server gave no answer."))
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) { onDelivered?() }
}
