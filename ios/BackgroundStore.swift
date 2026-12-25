import Foundation

/// How one try of a run ended.
struct BackgroundOutcome {
    var ok: Bool
    /// Whether a failed try may be repeated.
    var retry = false
    var status: Int?
    var result: Any?
    var code = ""
    var message = ""
    /// The shortest wait a server asked for.
    var retryAfterMs: Int64 = 0

    static func success(_ result: Any? = nil, status: Int? = nil) -> BackgroundOutcome {
        BackgroundOutcome(ok: true, status: status, result: result)
    }

    static func failure(
        _ code: String, _ message: String, retry: Bool = true, status: Int? = nil, retryAfterMs: Int64 = 0
    ) -> BackgroundOutcome {
        BackgroundOutcome(
            ok: false, retry: retry, status: status, code: code, message: message, retryAfterMs: retryAfterMs)
    }
}

/// A run that waits for its time, its needs or a retry.
struct BackgroundPendingRun {
    let run: [String: Any]
    let job: [String: Any]
    let isWorking: Bool

    var runId: String { run["runId"] as? String ?? "" }
    var jobId: String { run["jobId"] as? String ?? "" }
    var trigger: String { run["trigger"] as? String ?? "" }
    var attempt: Int { (run["attempt"] as? NSNumber)?.intValue ?? 1 }
    var notBefore: Int64 { (run["notBefore"] as? NSNumber)?.int64Value ?? 0 }
    var action: [String: Any] { job["action"] as? [String: Any] ?? [:] }
    var network: String { job["network"] as? String ?? "none" }
    var charging: Bool { (job["charging"] as? NSNumber)?.boolValue ?? false }
    var timeoutMs: Int64 { (job["timeoutMs"] as? NSNumber)?.int64Value ?? 25_000 }
}

enum BackgroundStoreError: Error {
    /// A job can't take another run.
    case queueFull(String)
    /// The phone hasn't been unlocked since it started, so the file can't be read.
    case locked
}

/// The jobs, their waiting runs and the last results, in one file. The rules here are the same as in
/// `BackgroundStore.kt`; change both together.
///
/// A repeating job always has one waiting `schedule` run, and finishing it adds the next. A one-time job has
/// one `enqueue` run and is removed when that ends. An event adds a run to each job that waits for it. A run
/// stays in the file until its last try has ended, so one that was cut off is found again. Used on one queue.
final class BackgroundStore {
    static let schedule = "schedule"
    static let enqueue = "enqueue"
    static let manual = "manual"
    static let maxWaiting = 50
    private static let maxHistory = 100
    private static let maxResult = 4096
    private static let maxCutOff = 10
    private static let maxRetryDelayMs: Int64 = 5 * 3_600_000

    private let file: URL
    private let now: () -> Int64
    /// The jobs in the order they were added: `{ job, lastRun? }`.
    private var order: [String] = []
    private var jobs: [String: [String: Any]] = [:]
    private var queue: [[String: Any]] = []
    private var runs: [[String: Any]] = []
    /// The runs that are working now, by job. Only in memory: nothing works after a restart, except requests
    /// handed to iOS, which are marked again with ``markWorking(jobId:runId:)``.
    private var running: [String: String] = [:]

    /// Opens the file. Throws ``BackgroundStoreError/locked`` when it is there but can't be read yet.
    init(file: URL, now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) throws {
        self.file = file
        self.now = now
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        guard let data = try? Data(contentsOf: file) else { throw BackgroundStoreError.locked }
        guard let saved = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let savedJobs = saved["jobs"] as? [[String: Any]],
            let savedQueue = saved["queue"] as? [[String: Any]],
            let savedRuns = saved["history"] as? [[String: Any]]
        else {
            // Kept for a look; the app saves its jobs again at the next start.
            let broken = file.appendingPathExtension("broken")
            try? FileManager.default.removeItem(at: broken)
            try? FileManager.default.moveItem(at: file, to: broken)
            return
        }
        for entry in savedJobs {
            guard let id = (entry["job"] as? [String: Any])?["id"] as? String else { continue }
            order.append(id)
            jobs[id] = entry
        }
        queue = savedQueue
        runs = savedRuns
    }

    /// Adds or changes a job. Returns `false` when the same job is already there and nothing changed.
    func save(_ job: [String: Any]) throws -> Bool {
        let id = job["id"] as? String ?? ""
        let existing = jobs[id]
        if let old = existing?["job"] as? [String: Any], NSDictionary(dictionary: old).isEqual(to: job) { return false }

        var entry: [String: Any] = ["job": job]
        entry["lastRun"] = existing?["lastRun"]
        if existing == nil { order.append(id) }
        jobs[id] = entry

        // A changed repeating job keeps its place, unless its new interval is shorter.
        let planned = queue.first { Self.text($0, "jobId") == id && Self.text($0, "trigger") == Self.schedule }
        queue.removeAll {
            Self.text($0, "jobId") == id && [Self.schedule, Self.enqueue].contains(Self.text($0, "trigger"))
                && !isRunning($0)
        }
        switch job["kind"] as? String {
        case "every" where planned.map(isRunning) != true:
            let soonest = now() + Self.number(job, "everyMs")
            add(id, Self.schedule, nil, planned.map { min(Self.number($0, "notBefore"), soonest) } ?? now())
        case "once":
            add(id, Self.enqueue, nil, now() + Self.number(job, "delayMs"))
        default: break
        }
        try write()
        return true
    }

    /// Adds a run of one job. Returns `nil` when there is no such job.
    func run(_ id: String, data: Any?) throws -> String? {
        guard jobs[id] != nil else { return nil }
        if waiting(id) >= Self.maxWaiting {
            throw BackgroundStoreError.queueFull("\"\(id)\" already has \(Self.maxWaiting) runs waiting.")
        }
        let runId = add(id, Self.manual, data, now())
        try write()
        return runId
    }

    /// Adds a run to every job that waits for `event`. A `system` event that comes again before its last run has
    /// started doesn't add another, and neither does any event for a job with too many runs waiting.
    func trigger(_ event: String, data: Any?, system: Bool = false) throws -> [String] {
        var started: [String] = []
        for id in order {
            guard let job = jobs[id]?["job"] as? [String: Any], job["kind"] as? String == "event",
                job["event"] as? String == event
            else { continue }
            let waits = system && queue.contains {
                Self.text($0, "jobId") == id && Self.text($0, "trigger") == event && !isRunning($0)
            }
            if waits || waiting(id) >= Self.maxWaiting { continue }
            add(id, event, data, now())
            started.append(id)
        }
        if !started.isEmpty { try write() }
        return started
    }

    /// Removes a job and its waiting runs.
    func cancel(_ id: String) throws -> Bool {
        guard jobs.removeValue(forKey: id) != nil else { return false }
        order.removeAll { $0 == id }
        queue.removeAll { Self.text($0, "jobId") == id }
        try write()
        return true
    }

    /// Removes every job, and returns their ids.
    func cancelAll() throws -> [String] {
        let ids = order
        order = []
        jobs = [:]
        queue = []
        try write()
        return ids
    }

    /// Every run that hasn't ended, oldest first.
    func pending(jobId: String? = nil) -> [BackgroundPendingRun] {
        queue.compactMap { run in
            guard jobId == nil || Self.text(run, "jobId") == jobId else { return nil }
            return copy(run)
        }
    }

    func isJobRunning(_ jobId: String) -> Bool { running[jobId] != nil }

    /// Marks a run as working that goes on outside the app: a request iOS sends.
    func markWorking(jobId: String, runId: String) { running[jobId] = runId }

    /// Forgets that a cancelled job was working, so a new one with its name can start.
    func release(_ jobId: String) { running[jobId] = nil }

    /// Takes the next run of a job that is due and marks it as working, or returns `nil` when there is none or
    /// the job is working already: a job never overlaps itself. With `runId`, takes that run, due or not.
    func begin(_ jobId: String, runId: String? = nil) throws -> BackgroundPendingRun? {
        guard running[jobId] == nil else { return nil }
        while jobs[jobId] != nil {
            let due = queue.indices.filter { index in
                let run = queue[index]
                guard Self.text(run, "jobId") == jobId else { return false }
                if let runId { return Self.text(run, "runId") == runId }
                return Self.number(run, "notBefore") <= now()
            }
            guard let index = due.min(by: { Self.number(queue[$0], "notBefore") < Self.number(queue[$1], "notBefore") })
            else { return nil }
            running[jobId] = Self.text(queue[index], "runId")
            // Counts tries that never ended, because the app was stopped or crashed while working.
            let starts = Self.number(queue[index], "starts") + 1
            queue[index]["starts"] = starts
            queue[index]["startedAt"] = now()
            guard let claimed = copy(queue[index]) else { return nil }
            if starts <= Self.maxCutOff {
                try write()
                return claimed
            }
            _ = try finish(
                claimed, .failure("INTERRUPTED", "The run was cut off \(Self.maxCutOff) times.", retry: false))
        }
        return nil
    }

    /// Puts a run back that the system stopped before it could end. It doesn't count as a try.
    func interrupted(_ claimed: BackgroundPendingRun) throws {
        if running[claimed.jobId] == claimed.runId { running[claimed.jobId] = nil }
        guard let index = queue.firstIndex(where: { Self.text($0, "runId") == claimed.runId }) else { return }
        queue[index]["starts"] = max(0, Self.number(queue[index], "starts") - 1)
        try write()
    }

    /// Records how a try ended and plans what comes next. Returns the history entry.
    func finish(_ claimed: BackgroundPendingRun, _ outcome: BackgroundOutcome) throws -> [String: Any] {
        let id = claimed.jobId
        if running[id] == claimed.runId { running[id] = nil }
        let index = queue.firstIndex { Self.text($0, "runId") == claimed.runId }
        let job = jobs[id]?["job"] as? [String: Any] ?? claimed.job
        let willRetry = !outcome.ok && outcome.retry && index != nil && claimed.attempt < Int(Self.number(job, "attempts"))

        let startedAt = (index.map { queue[$0] } ?? claimed.run)["startedAt"] as? NSNumber
        let started = startedAt?.int64Value ?? now()
        var record: [String: Any] = [
            "runId": claimed.runId,
            "jobId": id,
            "trigger": claimed.trigger,
            "attempt": claimed.attempt,
            "ok": outcome.ok,
            "willRetry": willRetry,
            "startedAt": started,
            "finishedAt": now(),
        ]
        record["status"] = outcome.status
        if outcome.ok {
            if let result = outcome.result, !(result is NSNull),
                let json = try? JSONSerialization.data(withJSONObject: result, options: .fragmentsAllowed),
                json.count <= Self.maxResult {
                record["result"] = result
            }
        } else {
            record["error"] = ["code": outcome.code, "message": String(outcome.message.prefix(1000))]
        }
        runs.append(record)
        if runs.count > Self.maxHistory { runs.removeFirst(runs.count - Self.maxHistory) }
        jobs[id]?["lastRun"] = record

        if let index, willRetry {
            queue[index]["attempt"] = claimed.attempt + 1
            queue[index]["starts"] = 0
            queue[index]["notBefore"] = now() + Self.retryDelay(job, claimed.attempt, outcome.retryAfterMs)
        } else if let index {
            queue.remove(at: index)
            let kind = job["kind"] as? String
            if claimed.trigger == Self.schedule, kind == "every" {
                add(id, Self.schedule, nil, started + Self.number(job, "everyMs"))
            } else if kind == "once", !queue.contains(where: { Self.text($0, "jobId") == id }) {
                jobs[id] = nil
                order.removeAll { $0 == id }
            }
        }
        try write()
        return record
    }

    /// Every job, as `Background.list()` gives it.
    func list() -> [[String: Any]] {
        order.compactMap { id in
            guard let entry = jobs[id], let job = entry["job"] as? [String: Any] else { return nil }
            let waiting = queue.filter { Self.text($0, "jobId") == id && !isRunning($0) }
            var item: [String: Any] = [
                "id": id,
                "kind": job["kind"] ?? "",
                "state": running[id] != nil ? "running" : "waiting",
                "pendingRuns": waiting.count,
            ]
            if job["kind"] as? String == "every" { item["every"] = job["everyMs"] }
            if job["kind"] as? String == "event" { item["event"] = job["event"] }
            item["nextRunAt"] = waiting.map { Self.number($0, "notBefore") }.min()
            item["lastRun"] = entry["lastRun"]
            return item
        }
    }

    /// The last runs, newest first.
    func history(_ jobId: String?) -> [[String: Any]] {
        runs.reversed().filter { jobId == nil || Self.text($0, "jobId") == jobId }
    }

    private func isRunning(_ run: [String: Any]) -> Bool {
        running[Self.text(run, "jobId")] == Self.text(run, "runId")
    }

    private func waiting(_ id: String) -> Int { queue.filter { Self.text($0, "jobId") == id }.count }

    @discardableResult
    private func add(_ jobId: String, _ trigger: String, _ event: Any?, _ notBefore: Int64) -> String {
        let runId = UUID().uuidString.lowercased()
        queue.append([
            "runId": runId, "jobId": jobId, "trigger": trigger, "event": event ?? NSNull(), "notBefore": notBefore,
            "attempt": 1,
        ])
        return runId
    }

    private func copy(_ run: [String: Any]) -> BackgroundPendingRun? {
        guard let job = jobs[Self.text(run, "jobId")]?["job"] as? [String: Any] else { return nil }
        return BackgroundPendingRun(run: run, job: job, isWorking: isRunning(run))
    }

    private static func retryDelay(_ job: [String: Any], _ attempt: Int, _ retryAfterMs: Int64) -> Int64 {
        let base = number(job, "backoffMs")
        let delay = job["backoff"] as? String == "fixed" ? base : base << Int64(min(attempt - 1, 20))
        return min(max(delay, retryAfterMs), maxRetryDelayMs)
    }

    private static func text(_ values: [String: Any], _ key: String) -> String { values[key] as? String ?? "" }
    private static func number(_ values: [String: Any], _ key: String) -> Int64 {
        (values[key] as? NSNumber)?.int64Value ?? 0
    }

    /// Writes a new file and swaps it in, so a crash leaves the old or the new one, never half of one.
    private func write() throws {
        let state: [String: Any] = [
            "version": 1, "jobs": order.compactMap { jobs[$0] }, "queue": queue, "history": runs,
        ]
        let data = try JSONSerialization.data(withJSONObject: state)
        #if os(iOS)
        // Readable with a locked screen, which background work needs, but not before the first unlock.
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: file, options: .atomic)
        #endif
        var target = file
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? target.setResourceValues(values)
    }
}
