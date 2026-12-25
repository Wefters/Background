// Checks the rules of the job store on a Mac, the same ones as BackgroundStoreTest.kt:
//   mkdir -p /tmp/store && cp test/native/BackgroundStoreTest.swift /tmp/store/main.swift
//   swiftc -o /tmp/store/test ios/BackgroundStore.swift /tmp/store/main.swift && /tmp/store/test

import Foundation
var t: Int64 = 1_000_000
var failed = 0
func eq<T: Equatable>(_ a: T, _ b: T, _ what: String, line: Int = #line) {
    if a != b { failed += 1; print("FAIL \(what) line \(line): \(a) != \(b)") } else { print("ok   \(what)") }
}
let file = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("wbs-\(UUID().uuidString).json")
func open() -> BackgroundStore { try! BackgroundStore(file: file, now: { t }) }
func job(_ id: String, _ kind: String, every: Int = 0, delay: Int = 0, event: String = "", attempts: Int = 3, backoff: String = "exponential", data: Any = NSNull()) -> [String: Any] {
    ["id": id, "kind": kind, "everyMs": every, "delayMs": delay, "event": event, "network": "none", "charging": false,
     "timeoutMs": 25000, "attempts": attempts, "backoff": backoff, "backoffMs": 30000, "action": ["type": "task", "task": "t", "data": data]]
}
var s = open()
// every
eq(try! s.save(job("e", "every", every: 900_000)), true, "new job")
eq(try! s.save(job("e", "every", every: 900_000)), false, "same job")
s = open()
eq(try! s.save(job("e", "every", every: 900_000)), false, "same job after a restart")
var r = try! s.begin("e")!
eq(r.trigger, "schedule", "first run is due at once")
eq(try! s.begin("e") == nil, true, "a job doesn't overlap itself")
t += 5000
var rec = try! s.finish(r, .success(["n": 1]))
eq(rec["ok"] as! Bool, true, "ok"); eq((rec["result"] as! [String: Int])["n"], 1, "result kept")
eq(s.pending()[0].notBefore, 1_900_000, "next run counts from the start")
eq(try! s.begin("e") == nil, true, "not due yet")
_ = try! s.save(job("e", "every", every: 3_600_000)); eq(s.pending()[0].notBefore, 1_900_000, "longer interval keeps its place")
_ = try! s.save(job("e", "every", every: 890_000)); eq(s.pending()[0].notBefore, 1_895_000, "shorter interval comes sooner")
eq((s.list()[0]["lastRun"] as! [String: Any])["ok"] as! Bool, true, "a changed job keeps its last run")
// change while working
t = 1_895_000; r = try! s.begin("e")!
_ = try! s.save(job("e", "every", every: 1_000_000)); eq(s.pending().count, 1, "no second run while working")
_ = try! s.finish(r, .success()); eq(s.pending()[0].notBefore, 2_895_000, "new interval after the run")
// once + retries
_ = try! s.save(job("o", "once", delay: 1000)); eq(try! s.begin("o") == nil, true, "delay")
t += 1000; r = try! s.begin("o")!
rec = try! s.finish(r, .failure("X", "x")); eq(rec["willRetry"] as! Bool, true, "will retry")
eq(s.pending(jobId: "o")[0].notBefore - t, 30_000, "first wait"); eq(s.pending(jobId: "o")[0].runId, r.runId, "same run id")
t += 30_000; r = try! s.begin("o")!; eq(r.attempt, 2, "second try")
_ = try! s.finish(r, .failure("X", "x", retryAfterMs: 90_000)); eq(s.pending(jobId: "o")[0].notBefore - t, 90_000, "Retry-After counts")
t += 90_000; r = try! s.begin("o")!
rec = try! s.finish(r, .failure("X", "x")); eq(rec["willRetry"] as! Bool, false, "tries are over")
eq(s.list().count, 1, "finished one-time job is gone"); eq(s.history("o").count, 3, "history stays")
_ = try! s.save(job("f", "once", backoff: "fixed")); r = try! s.begin("f")!; _ = try! s.finish(r, .failure("X", "x"))
t += 30_000; r = try! s.begin("f")!; _ = try! s.finish(r, .failure("X", "x")); eq(s.pending(jobId: "f")[0].notBefore - t, 30_000, "fixed wait")
t += 30_000; r = try! s.begin("f")!; rec = try! s.finish(r, .failure("X", "x", retry: false)); eq(rec["willRetry"] as! Bool, false, "final error")
// once replaced while working
_ = try! s.save(job("p", "once", data: 1)); r = try! s.begin("p")!
_ = try! s.save(job("p", "once", data: 2)); eq(s.pending(jobId: "p").count, 2, "new run waits for the old one")
_ = try! s.finish(r, .success()); let r2 = try! s.begin("p"); eq(r2 != nil, true, "then runs"); _ = try! s.finish(r2!, .success())
eq(s.pending(jobId: "p").count, 0, "and ends")
// events
_ = try! s.save(job("v", "event", event: "go"))
eq(try! s.trigger("go", data: ["a": 1]), ["v"], "event"); eq(try! s.trigger("no", data: nil), [], "unknown event")
eq(try! s.trigger("go", data: 2, system: true), [], "a system event waits once"); eq(try! s.trigger("go", data: 2), ["v"], "own events all count")
for _ in 0..<60 { _ = try! s.trigger("go", data: nil) }; eq(s.pending(jobId: "v").count, 50, "waiting runs are limited")
do { _ = try s.run("v", data: nil); eq(true, false, "queue full") } catch { eq(true, true, "queue full") }
eq(try! s.run("none", data: nil), nil, "unknown job")
r = try! s.begin("v")!; eq((r.run["event"] as! [String: Int])["a"], 1, "oldest first, with its data")
_ = try! s.finish(r, .success()); eq(s.pending(jobId: "v").count, 49, "event job stays")
// cancel while working
r = try! s.begin("v")!; eq(try! s.cancel("v"), true, "cancel"); eq(try! s.cancel("v"), false, "cancel twice")
_ = try! s.finish(r, .failure("X", "x")); eq(s.pending(jobId: "v").count, 0, "no retry after cancel")
// cut off
_ = try! s.save(job("c", "once"))
for _ in 0..<10 { r = try! s.begin("c")!; eq(r.attempt, 1, "a cut-off run isn't a try"); s = open() }
eq(try! s.begin("c") == nil, true, "given up after ten"); eq(((s.history("c")[0]["error"]) as! [String: String])["code"], "INTERRUPTED", "says why")
_ = try! s.save(job("i", "once")); for _ in 0..<15 { r = try! s.begin("i")!; try! s.interrupted(r) }; eq(s.pending(jobId: "i").count, 1, "stops by the system don't count")
// big result, history limit
r = try! s.begin("i")!; rec = try! s.finish(r, .success(String(repeating: "x", count: 5000))); eq(rec["result"] == nil, true, "large result dropped")
_ = try! s.save(job("h", "event", event: "h")); for _ in 0..<120 { _ = try! s.run("h", data: nil); _ = try! s.finish(s.begin("h")!, .success()) }; eq(s.history(nil).count, 100, "history limit")
eq(try! s.cancelAll().count > 0, true, "cancel all"); eq(s.list().count, 0, "none left")
try! Data("{oops".utf8).write(to: file); s = open(); eq(s.list().count, 0, "broken file starts empty"); eq(FileManager.default.fileExists(atPath: file.path + ".broken"), true, "and is kept")
print(failed == 0 ? "ALL OK" : "\(failed) FAILED"); exit(failed == 0 ? 0 : 1)
