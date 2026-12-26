import BackgroundTasks
import Foundation
import UIKit

/// Keeps the app's background jobs. Works with no screen too, so tasks can add and start jobs.
final class BackgroundPlugin: WefterPlugin {

    /// Adds or changes a job; its form is `JobRecord` in `src/jobs.ts`.
    // @WefterMethod
    func save(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        let job = payload["job"] as? [String: Any] ?? [:]
        try check(job)
        answer(callback) { ["id": job["id"] ?? "", "changed": try $0.save(job)] }
    }

    /// Refuses what could never work, while the developer is looking.
    private func check(_ job: [String: Any]) throws {
        func need(_ plugin: String, _ method: String, _ why: String) throws {
            if !BackgroundBridge.supports(plugin, method) {
                throw WefterError(
                    code: "NOT_AVAILABLE_IN_BACKGROUND",
                    message: "\(why) needs \(plugin).\(method), which this app can't call in the background.")
            }
        }
        if job["kind"] as? String == "event", job["event"] as? String == "boot" {
            throw WefterError(code: "UNSUPPORTED_TRIGGER", message: "iOS doesn't start apps when the phone starts.")
        }
        let action = job["action"] as? [String: Any] ?? [:]
        switch action["type"] as? String {
        case "task":
            if BackgroundScript.url == nil {
                throw WefterError(
                    code: "NO_BACKGROUND_SCRIPT",
                    message: "Tasks need a background script: set \"background.entry\" in wefter.config.json and sync.")
            }
        case "plugin": try need(action["plugin"] as? String ?? "", action["method"] as? String ?? "", "The job")
        default:
            if let error = BackgroundHttp.refusal(URL(string: action["url"] as? String ?? "")) {
                throw WefterError(code: "INVALID_URL", message: error.message)
            }
            if action["saveTo"] is String { try need("storage", "set", "\"saveTo\"") }
            if (action["headers"] as? [String: Any] ?? [:]).values.contains(where: { !($0 is String) }) {
                try need("secure-storage", "get", "A secret header")
            }
        }
    }

    /// Runs a job now, next to its schedule.
    // @WefterMethod
    func run(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        let id = payload["id"] as? String ?? ""
        answer(callback) { store in
            guard let runId = try store.run(id, data: payload["data"]) else {
                throw WefterError(code: "UNKNOWN_JOB", message: "There is no job \"\(id)\".")
            }
            return ["runId": runId]
        }
    }

    /// Starts the jobs that wait for an event.
    // @WefterMethod
    func trigger(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        // A push or a notification's button may have woken the app for some seconds.
        BackgroundJobs.shared.stayAwake()
        answer(callback) { ["jobs": try $0.trigger(payload["event"] as? String ?? "", data: payload["data"])] }
    }

    /// Removes a job and stops it.
    // @WefterMethod
    func cancel(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        let id = payload["id"] as? String ?? ""
        answer(callback) { store in
            let cancelled = try store.cancel(id)
            if cancelled { BackgroundJobs.shared.stop([id]) }
            return ["cancelled": cancelled]
        }
    }

    /// Removes every job.
    // @WefterMethod
    func cancelAll(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        answer(callback) { store in
            BackgroundJobs.shared.stop(try store.cancelAll())
            return ["success": true]
        }
    }

    /// Every job with its next and last run.
    // @WefterMethod
    func list(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        answer(callback) { ["jobs": $0.list()] }
    }

    /// The last runs, newest first.
    // @WefterMethod
    func history(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        answer(callback) { ["runs": $0.history(payload["id"] as? String)] }
    }

    /// Whether iOS lets the app work in the background.
    // @WefterMethod
    func getStatus(payload: [String: Any], callback: @escaping (Result<Any, Error>) -> Void) throws {
        DispatchQueue.main.async {
            var status: [String: Any] = ["state": "available", "hasScript": BackgroundScript.url != nil]
            if UIApplication.shared.backgroundRefreshStatus != .available {
                status["state"] = "restricted"
                status["reason"] = ProcessInfo.processInfo.isLowPowerModeEnabled ? "lowPowerMode" : "backgroundRefreshOff"
            }
            self.resolve(callback, data: status)
        }
    }

    /// Works out an answer on the jobs' queue.
    private func answer(
        _ callback: @escaping (Result<Any, Error>) -> Void, _ work: @escaping (BackgroundStore) throws -> [String: Any]
    ) {
        BackgroundJobs.shared.async(work) { result in
            switch result {
            case .success(let data): self.resolve(callback, data: data)
            case .failure(BackgroundStoreError.queueFull(let message)):
                self.reject(callback, code: "QUEUE_FULL", message: message)
            case .failure(BackgroundStoreError.locked):
                self.reject(
                    callback, code: "BACKGROUND_ERROR", message: "The jobs can't be read until the phone is unlocked.")
            case .failure(let error as WefterError): self.reject(callback, code: error.code, message: error.message)
            case .failure(let error):
                self.reject(callback, code: "BACKGROUND_ERROR", message: error.localizedDescription)
            }
        }
    }

    // MARK: App hooks

    override class func appDidFinishLaunching(options: [UIApplication.LaunchOptionsKey: Any]?) throws {
        BackgroundJobs.shared.start()
    }

    override class func performBackgroundTask(_ task: BGTask) throws {
        BackgroundJobs.shared.perform(task)
    }

    override class func handleEventsForBackgroundURLSession(
        _ identifier: String, completion: @escaping () -> Void
    ) throws -> Bool {
        guard identifier == BackgroundTransfers.identifier else { return false }
        BackgroundJobs.shared.deliver(completion)
        return true
    }
}
