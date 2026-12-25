import Foundation

/// An answer from a server.
struct BackgroundResponse {
    let status: Int
    let url: String
    let headers: [String: String]
    let body: Data
}

/// An error with a message for the developer, and whether another try may help.
struct BackgroundHttpError: LocalizedError {
    let code: String
    let message: String
    var retry = true
    var errorDescription: String? { message }
}

/// One HTTP request without cookies or a cache.
final class BackgroundHttp: NSObject, URLSessionDataDelegate {
    private static let maxRedirects = 5
    static let maxBytes = 5 * 1024 * 1024
    private static let alwaysPrivate: Set<String> = ["authorization", "cookie", "proxy-authorization"]

    private let redirect: String
    private let secrets: Set<String>
    private let done: (Result<BackgroundResponse, BackgroundHttpError>) -> Void
    private var session: URLSession?
    private var body = Data()
    private var redirects = 0
    private var failure: BackgroundHttpError?

    /// Sends the request; `done` is called once, on a queue of its own.
    ///
    /// - Parameters:
    ///   - redirect: `follow`, `manual` (gives the redirect itself) or `error`.
    ///   - secrets: Header names in lower case that must not reach another host after a redirect.
    init(
        _ request: URLRequest, timeoutMs: Int64, redirect: String = "follow", secrets: Set<String> = [],
        done: @escaping (Result<BackgroundResponse, BackgroundHttpError>) -> Void
    ) {
        self.redirect = redirect
        self.secrets = secrets
        self.done = done
        super.init()
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        if let error = Self.refusal(request.url) {
            queue.addOperation { done(.failure(error)) }
            return
        }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        let seconds = max(0.001, Double(timeoutMs) / 1000)
        config.timeoutIntervalForRequest = seconds
        config.timeoutIntervalForResource = seconds
        let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
        self.session = session
        session.dataTask(with: request).resume()
        session.finishTasksAndInvalidate()
    }

    /// Ends the request; `done` is called with an error.
    func stop() { session?.invalidateAndCancel() }

    /// Why an address can't be used, if so. Debug builds may use http, for a server on the developer's computer.
    static func refusal(_ url: URL?) -> BackgroundHttpError? {
        let scheme = url?.scheme?.lowercased()
        #if DEBUG
        if scheme == "http" { return nil }
        #endif
        if scheme == "https" { return nil }
        return BackgroundHttpError(
            code: "REQUEST_FAILED", message: "Only https addresses can be used in a release build.", retry: false)
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        if redirect == "manual" { return completionHandler(nil) }
        redirects += 1
        if redirect == "error" {
            failure = BackgroundHttpError(code: "NETWORK_ERROR", message: "The server redirected to another address.")
        } else if redirects > Self.maxRedirects {
            failure = BackgroundHttpError(code: "NETWORK_ERROR", message: "The server redirected too many times.")
        } else {
            failure = Self.refusal(request.url)
        }
        if failure != nil {
            task.cancel()
            return completionHandler(nil)
        }
        var next = request
        let from = response.url, to = request.url
        if from?.host != to?.host || from?.port != to?.port || from?.scheme != to?.scheme {
            for name in (next.allHTTPHeaderFields ?? [:]).keys
            where secrets.contains(name.lowercased()) || Self.alwaysPrivate.contains(name.lowercased()) {
                next.setValue(nil, forHTTPHeaderField: name)
            }
        }
        completionHandler(next)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        body.append(data)
        if body.count > Self.maxBytes {
            failure = BackgroundHttpError(
                code: "REQUEST_FAILED", message: "The answer is larger than 5 MB.", retry: false)
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let failure {
            done(.failure(failure))
        } else if let error {
            done(.failure(Self.describe(error)))
        } else if let response = task.response as? HTTPURLResponse {
            done(.success(BackgroundResponse(
                status: response.statusCode, url: response.url?.absoluteString ?? "",
                headers: Self.headers(response), body: body)))
        } else {
            done(.failure(BackgroundHttpError(code: "NETWORK_ERROR", message: "The server gave no answer.")))
        }
    }

    static func describe(_ error: Error) -> BackgroundHttpError {
        let timedOut = (error as? URLError)?.code == .timedOut
        return BackgroundHttpError(
            code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
            message: timedOut ? "The server took too long to answer." : error.localizedDescription)
    }

    static func headers(_ response: HTTPURLResponse) -> [String: String] {
        var headers: [String: String] = [:]
        for (name, value) in response.allHeaderFields { headers["\(name)".lowercased()] = "\(value)" }
        return headers
    }

    /// Reads `Retry-After`: seconds, or a date.
    static func retryAfterMs(_ value: String?, now: Date = Date()) -> Int64 {
        guard let value = value?.trimmingCharacters(in: .whitespaces) else { return 0 }
        if let seconds = Int64(value) { return min(max(seconds, 0), 1_000_000) * 1000 }
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        guard let date = format.date(from: value) else { return 0 }
        return Int64(max(0, min(date.timeIntervalSince(now), 1_000_000)) * 1000)
    }

    /// The outcome of a job's request with this status, or `nil` when it worked.
    static func failure(status: Int, retryAfter: String?) -> BackgroundOutcome? {
        if (200..<300).contains(status) { return nil }
        return .failure(
            "HTTP_ERROR", "The server answered \(status).", retry: status == 408 || status == 429 || status >= 500,
            status: status, retryAfterMs: retryAfterMs(retryAfter))
    }
}
