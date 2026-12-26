import BackgroundTasks
import Foundation
import Network
import UIKit

/// Decides when jobs run. iOS only lets an app work while it is open, for some seconds after it is left, and in
/// the background tasks iOS starts when it likes. Each of those is a chance to run everything that is due; before
/// the app goes to sleep, requests are handed to iOS and the next background tasks are asked for.
///
/// Everything here happens on `queue`.
final class BackgroundJobs {
    static let shared = BackgroundJobs()
    static let refreshTask = "dev.wefter.background.refresh"
    static let processingTask = "dev.wefter.background.processing"
    private static let maxAtOnce = 3
    /// iOS gives about 30 seconds after the app is left and in a refresh task; longer jobs wait for the app or a
    /// processing task.
    private static let shortMs: Int64 = 26_000

    /// Time iOS gives the app while it isn't open.
    private final class Window {
        let isLong: Bool
        let close: (Bool) -> Void
        init(isLong: Bool, close: @escaping (Bool) -> Void) {
            self.isLong = isLong
            self.close = close
        }
    }

    private let queue = DispatchQueue(label: "dev.wefter.background.jobs")
    private var opened: BackgroundStore?
    private var executions: [String: (claimed: BackgroundPendingRun, work: BackgroundExecution)] = [:]
    private var windows: [ObjectIdentifier: Window] = [:]
    private var isOpen = false
    private var hasStarted = false
    private var isCharging = false
    private var path: NWPath?
    private let monitor = NWPathMonitor()
    private var timer: DispatchSourceTimer?

    private lazy var transfers = BackgroundTransfers(queue: queue, folder: folder.appendingPathComponent("wefter-background"))
    /// Whether the requests iOS had from an earlier start of the app are known. Until then nothing runs, so none is
    /// sent twice.
    private var isRestored = false
    /// Answers of requests iOS sent that are still being saved, and what to call when all are.
    private var settling = 0
    private var delivered: (() -> Void)?

    private var folder: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    }

    /// Runs `work` with the store on the jobs' queue, then starts what is due. Throws in `done` when the store can't
    /// be opened.
    func async<T>(_ work: @escaping (BackgroundStore) throws -> T, done: @escaping (Result<T, Error>) -> Void) {
        queue.async {
            done(Result { try work(self.store()) })
            self.pump()
        }
    }

    private func store() throws -> BackgroundStore {
        if let opened { return opened }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let store = try BackgroundStore(file: folder.appendingPathComponent("wefter-background.json"))
        opened = store
        return store
    }

    // MARK: Following the app

    /// Starts following the app. Called on the main thread when the app launches.
    func start() {
        let center = NotificationCenter.default
        func on(_ name: Notification.Name, _ body: @escaping () -> Void) {
            center.addObserver(forName: name, object: nil, queue: .main) { _ in body() }
        }
        on(UIApplication.didBecomeActiveNotification) { self.queue.async { self.entered() } }
        on(UIApplication.didEnterBackgroundNotification) { self.left() }
        on(UIApplication.protectedDataDidBecomeAvailableNotification) { self.queue.async { self.pump() } }
        UIDevice.current.isBatteryMonitoringEnabled = true
        let readBattery = {
            let charging = [.charging, .full].contains(UIDevice.current.batteryState)
            self.queue.async {
                self.isCharging = charging
                self.pump()
            }
        }
        on(UIDevice.batteryStateDidChangeNotification, readBattery)
        readBattery()
        monitor.pathUpdateHandler = { path in
            self.path = path
            self.pump()
        }
        monitor.start(queue: queue)
        queue.async(execute: restore)
    }

    private func restore() {
        transfers.onFinished = transferred
        transfers.onDelivered = {
            self.settling += 1
            self.settled()
        }
        let mayHaveSent = (try? store().pending().contains { $0.run["starts"] != nil && BackgroundTransfers.canTake($0) }) ?? true
        guard mayHaveSent else {
            isRestored = true
            return pump()
        }
        transfers.restore { runIds in
            if let store = try? self.store() {
                for run in store.pending() where runIds.contains(run.runId) {
                    store.markWorking(jobId: run.jobId, runId: run.runId)
                }
            }
            // Answers that are ready arrive right after this, and must be known before anything is sent again.
            self.queue.asyncAfter(deadline: .now() + 1) {
                self.isRestored = true
                if self.isOpen { self.transfers.cancel(unsent: true) }
                self.pump()
            }
        }
    }

    private func entered() {
        guard !isOpen else { return }
        isOpen = true
        if !hasStarted { _ = try? store().trigger("appStart", data: nil, system: true) }
        hasStarted = true
        _ = try? store().trigger("appForeground", data: nil, system: true)
        // The app can send what iOS hasn't yet, and sooner.
        if isRestored { transfers.cancel(unsent: true) }
        pump()
    }

    /// The app was left: asks for the time iOS gives to finish up.
    private func left() {
        let window = openWindow(isLong: false)
        queue.async {
            self.isOpen = false
            _ = try? self.store().trigger("appBackground", data: nil, system: true)
            // Asked for now too, in case the app is ended before its time is up.
            self.askForTasks()
            if window == nil { self.sleep() } else { self.pump() }
        }
    }

    /// Asks for time to run jobs when something woke the app without opening it. The time ends when no job is due.
    /// Main thread.
    func stayAwake() {
        if UIApplication.shared.applicationState == .background { _ = openWindow(isLong: false) }
    }

    /// Asks iOS for time after the app was left. Main thread.
    private func openWindow(isLong: Bool) -> Window? {
        var id = UIBackgroundTaskIdentifier.invalid
        let window = Window(isLong: isLong) { _ in
            DispatchQueue.main.async {
                UIApplication.shared.endBackgroundTask(id)
                id = .invalid
            }
        }
        id = UIApplication.shared.beginBackgroundTask(withName: "wefter.background") { [weak window] in
            guard let window else { return }
            self.queue.async { self.expire(window) }
        }
        guard id != .invalid else { return nil }
        queue.async { self.windows[ObjectIdentifier(window)] = window }
        return window
    }

    /// iOS started one of the background tasks.
    func perform(_ task: BGTask) {
        let window = Window(isLong: task.identifier == Self.processingTask) { task.setTaskCompleted(success: $0) }
        task.expirationHandler = { self.queue.async { self.expire(window) } }
        queue.async {
            self.windows[ObjectIdentifier(window)] = window
            self.pump()
        }
    }

    /// iOS woke the app with answers to requests it sent.
    func deliver(_ completion: @escaping () -> Void) {
        queue.async {
            self.delivered = completion
            // Connecting to the session makes iOS deliver them.
            self.transfers.restore { _ in }
        }
    }

    // MARK: Running

    /// Runs every job that is due and may run now.
    private func pump() {
        guard isRestored, isOpen || !windows.isEmpty, let store = try? store() else { return }
        let mayBeLong = isOpen || windows.values.contains(where: \.isLong)
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var next: Int64?
        for run in store.pending().sorted(by: { $0.notBefore < $1.notBefore }) {
            if store.isJobRunning(run.jobId) { continue }
            if run.notBefore > now {
                next = min(next ?? .max, run.notBefore)
                continue
            }
            guard executions.count < Self.maxAtOnce else { break }
            if needsAreMet(run), mayBeLong || run.timeoutMs <= Self.shortMs { begin(run, store) }
        }
        setTimer(next)
        // Without a path yet it isn't known whether jobs that need the network can run.
        if !isOpen, executions.isEmpty, path != nil { sleep() }
    }

    private func needsAreMet(_ run: BackgroundPendingRun) -> Bool {
        if run.charging && !isCharging { return false }
        switch run.network {
        case "any": return path?.status == .satisfied
        case "unmetered": return path.map { $0.status == .satisfied && !$0.isExpensive && !$0.isConstrained } ?? false
        default: return true
        }
    }

    private func begin(_ run: BackgroundPendingRun, _ store: BackgroundStore) {
        guard let claimed = try? store.begin(run.jobId, runId: run.runId) else { return }
        let work = BackgroundExecution(claimed, queue: queue) { outcome in
            self.executions[claimed.jobId] = nil
            self.finish(claimed, outcome)
            self.pump()
        }
        executions[claimed.jobId] = (claimed, work)
        work.start()
    }

    private func finish(_ claimed: BackgroundPendingRun, _ outcome: BackgroundOutcome) {
        if !outcome.ok {
            NSLog("[Wefter] Background job \"%@\" failed: %@: %@", claimed.jobId, outcome.code, outcome.message)
        }
        if let record = try? store().finish(claimed, outcome) { Self.emit("background:finished", record) }
    }

    /// Stops a job that was cancelled.
    func stop(_ jobIds: [String]) {
        queue.async {
            for id in jobIds {
                self.executions.removeValue(forKey: id)?.work.stop()
                self.opened?.release(id)
            }
            let left = Set((self.opened?.pending() ?? []).map(\.runId))
            self.transfers.cancel { !left.contains($0) }
            self.pump()
        }
    }

    private func setTimer(_ at: Int64?) {
        timer?.cancel()
        timer = nil
        guard let at else { return }
        let source = DispatchSource.makeTimerSource(queue: queue)
        source.schedule(wallDeadline: DispatchWallTime(timespec: timespec(tv_sec: Int(at / 1000) + 1, tv_nsec: 0)))
        source.setEventHandler { self.pump() }
        source.resume()
        timer = source
    }

    // MARK: Going to sleep

    /// A window's time is up: stops what still runs, unless something else keeps the app awake.
    private func expire(_ window: Window) {
        guard windows[ObjectIdentifier(window)] != nil else { return }
        if windows.count > 1 || isOpen {
            windows[ObjectIdentifier(window)] = nil
            window.close(false)
            return
        }
        for (claimed, work) in executions.values {
            work.stop()
            try? opened?.interrupted(claimed)
        }
        let finished = executions.isEmpty
        executions = [:]
        sleep(success: finished)
    }

    /// Hands iOS what is left and gives the time back.
    private func sleep(success: Bool = true) {
        timer?.cancel()
        timer = nil
        let closing = Array(windows.values)
        windows = [:]
        var isClosed = false
        let close = {
            guard !isClosed else { return }
            isClosed = true
            self.askForTasks()
            closing.forEach { $0.close(success) }
        }
        handOver(then: close)
        // iOS ends an app that keeps its time too long.
        queue.asyncAfter(deadline: .now() + 2, execute: close)
    }

    /// Gives iOS the requests that wait for the network, a retry or a later time.
    private func handOver(then done: @escaping () -> Void) {
        let group = DispatchGroup()
        if isRestored, let store = opened {
            for run in store.pending() where BackgroundTransfers.canTake(run) && !store.isJobRunning(run.jobId) {
                guard let claimed = try? store.begin(run.jobId, runId: run.runId) else { continue }
                group.enter()
                BackgroundExecution.prepare(claimed) { prepared in
                    self.queue.async {
                        defer { group.leave() }
                        if case .success(let (request, _)) = prepared, BackgroundHttp.refusal(request.url) == nil,
                            (try? self.transfers.send(request, for: claimed)) != nil { return }
                        try? store.interrupted(claimed)
                    }
                }
            }
        }
        group.notify(queue: queue, execute: done)
    }

    /// Takes the answer to a request iOS sent.
    private func transferred(
        _ runId: String, _ answer: (status: Int, retryAfter: String?, body: Data)?, _ error: BackgroundHttpError?
    ) {
        guard let store = try? store(), let claimed = store.pending().first(where: { $0.runId == runId }) else { return }
        if let answer {
            settling += 1
            BackgroundExecution.settle(claimed, status: answer.status, retryAfter: answer.retryAfter, body: answer.body) { outcome in
                self.queue.async {
                    self.finish(claimed, outcome)
                    self.pump()
                    self.settled()
                }
            }
        } else if let error {
            finish(claimed, .failure(error.code, error.message, retry: error.retry))
            pump()
        } else {
            try? store.interrupted(claimed)
            pump()
        }
    }

    /// Tells iOS the answers are dealt with, once all are.
    private func settled() {
        settling -= 1
        guard settling == 0, let delivered else { return }
        self.delivered = nil
        askForTasks()
        DispatchQueue.main.async(execute: delivered)
    }

    /// Asks iOS for a background task when the next job is due.
    private func askForTasks() {
        let runs = (opened?.pending() ?? []).filter { !$0.isWorking || executions[$0.jobId] != nil }
        let short = runs.filter { !$0.charging && $0.timeoutMs <= Self.shortMs }
        submit(BGAppRefreshTaskRequest(identifier: Self.refreshTask), for: short)
        let processing = BGProcessingTaskRequest(identifier: Self.processingTask)
        processing.requiresNetworkConnectivity = runs.allSatisfy { $0.network != "none" }
        processing.requiresExternalPower = runs.allSatisfy(\.charging)
        submit(processing, for: runs)
    }

    private func submit(_ request: BGTaskRequest, for runs: [BackgroundPendingRun]) {
        guard let next = runs.map(\.notBefore).min() else {
            return BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: request.identifier)
        }
        request.earliestBeginDate = Date(timeIntervalSince1970: Double(next) / 1000)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            #if DEBUG && !targetEnvironment(simulator)
            NSLog("[Wefter] iOS refused the background task %@: %@", request.identifier, error.localizedDescription)
            #endif
        }
    }

    /// Sends an event to the page, when the app has one.
    static func emit(_ name: String, _ data: [String: Any]) {
        (WefterBridge.plugin(withId: "background") as? BackgroundPlugin)?.emit(name, data)
    }
}
