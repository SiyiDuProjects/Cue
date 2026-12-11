// Offline integration test of the real AppStore/CaptureController/AudioSink.
// Synthetic PCM and an in-memory control socket only: no devices, keys or network.
import AppKit
import AVFoundation
import CueCore
import Security

@MainActor final class ControlSocket: SocketConnection {
  var maximumMessageSize = 0
  var closeCode = URLSessionWebSocketTask.CloseCode.invalid
  /// Network latency before `started`; nil replies synchronously.
  var startedDelay: Duration?
  var sent: [JSON] = []
  private var pending: [JSON] = []
  private var receiver: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
  func resume() {}
  func cancel(with code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    closeCode = code
    receiver?.resume(throwing: CueError("closed")); receiver = nil
  }
  func push(_ event: JSON) {
    if let receiver {
      self.receiver = nil
      let data = try! JSONSerialization.data(withJSONObject: event)
      receiver.resume(returning: .string(String(decoding: data, as: UTF8.self)))
    } else { pending.append(event) }
  }
  func send(_ message: URLSessionWebSocketTask.Message) async throws {
    guard case .string(let raw) = message,
      let value = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON else { return }
    sent.append(value)
    switch value["type"] as? String {
    case "authenticate": push(["type": "session_ready", "protocol": "cue-chat-v4"])
    default: break
    }
  }
  func localStart(_ store: AppStore) {
    if let startedDelay {
      Task { @MainActor in try await Task.sleep(for: startedDelay); store.transcriptionState(["type": "started"]) }
    } else { store.transcriptionState(["type": "started"]) }
  }
  func receive() async throws -> URLSessionWebSocketTask.Message {
    if !pending.isEmpty {
      return .string(String(decoding: try JSONSerialization.data(withJSONObject: pending.removeFirst()), as: UTF8.self))
    }
    return try await withCheckedThrowingContinuation { receiver = $0 }
  }
}

final class SyntheticPCM: @unchecked Sendable {
  let sink: AudioSink
  private let timer: DispatchSourceTimer
  private var expected = ["candidate": Data(), "interviewer": Data()]
  private var sequence: Int16 = 0
  init(sink: AudioSink) {
    self.sink = sink
    timer = DispatchSource.makeTimerSource(queue: sink.queue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(20))
    timer.setEventHandler { [weak self] in self?.produce() }
    timer.resume()
  }
  private func produce() {
    sequence += 1
    for (role, sign) in [("candidate", Int16(1)), ("interviewer", Int16(-1))] {
      let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: true)!
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480)!
      buffer.frameLength = 480
      buffer.int16ChannelData![0].initialize(repeating: sequence * sign, count: 480)
      expected[role]!.append(Data(bytes: buffer.int16ChannelData![0], count: 960))
      sink.consume(buffer, role: role)
    }
  }
  func stop() async {
    timer.cancel()
    await withCheckedContinuation { continuation in
      sink.queue.async { continuation.resume() }
    }
  }
  // Called only after stop has joined the producer queue.
  var produced: [String: Data] { expected }
}

@MainActor final class SyntheticSession: AudioCaptureSession {
  let sink: AudioSink
  let pcm: SyntheticPCM
  let stopDelay: Duration
  init(sink: AudioSink, stopDelay: Duration) {
    self.sink = sink; self.stopDelay = stopDelay
    pcm = SyntheticPCM(sink: sink)
  }
  func stop() async throws {
    try await Task.sleep(for: stopDelay)
    await pcm.stop()
  }
}

@main struct AudioDeliveryChecks {
  @MainActor static var checked = 0
  @MainActor static func require(_ ok: @autoclosure () -> Bool, _ label: String) {
    guard ok() else { fputs("FAIL \(label)\n", stderr); exit(1) }
    checked += 1
    print("PASS \(label)")
  }
  @MainActor static func scenario(_ name: String, startDelay: Duration = .zero,
      stopDelay: Duration = .zero, mode: RunLoop.Mode? = nil, overflow: Bool = false) async throws {
    guard CommandLine.arguments.count == 1 || CommandLine.arguments.dropFirst().contains(name) else { return }
    let socket = ControlSocket()
    let link = SocketLink(url: URL(string: "wss://example.invalid/capture/socket")!, token: "synthetic", role: "desktop", connectionFactory: { _ in socket })
    var session: SyntheticSession?
    let capture = CaptureController { sink, _ in
      let created = SyntheticSession(sink: sink, stopDelay: stopDelay)
      session = created
      try await Task.sleep(for: startDelay)
      return created
    }
    let store = AppStore(capture: capture, connection: link)
    var received = ["candidate": Data(), "interviewer": Data()]
    var errors: [String] = []
    var stoppedBytes = 0
    var askBytes = 0
    store.onEvent = { event in
      switch event["type"] as? String {
      case "pcm":
        let role = event["role"] as! String
        received[role]!.append(Data(base64Encoded: event["data"] as! String)!)
      case "error": errors.append(event["detail"] as? String ?? "unknown")
      case "audio_control":
        let value = event["value"] as! JSON
        if value["type"] as? String == "start" { socket.localStart(store) }
        if value["type"] as? String == "stop" {
          stoppedBytes = received.values.reduce(0) { $0 + $1.count }

        } else if value["type"] as? String == "ask" {
          askBytes = received.values.reduce(0) { $0 + $1.count }
        }
      default: break
      }
    }
    for _ in 0..<100 where !link.ready { try await Task.sleep(for: .milliseconds(10)) }
    require(link.ready, "\(name): fake control socket ready")
    try await store.audio(true)
    if overflow {
      // A genuinely blocked UI thread still exceeds the bounded mailbox. Do
      // not turn real loss into a silent success while fixing run-loop pauses.
      Thread.sleep(forTimeInterval: 0.8)
    } else if let mode {
      // Use AppKit's actual tracking/modal run-loop modes with a background PCM producer.
      let keepAlive = Timer(timeInterval: 0.02, repeats: true) { _ in }
      RunLoop.main.add(keepAlive, forMode: mode)
      let end = Date().addingTimeInterval(1.2)
      while Date() < end { _ = RunLoop.main.run(mode: mode, before: end) }
      keepAlive.invalidate()
    } else { try await Task.sleep(for: .milliseconds(200)) }
    try await store.command(["type": "ask", "id": "synthetic"])
    require(askBytes > 0, "\(name): PCM precedes ask marker")
    try await store.audio(false)
    require(store.phase == "idle", "\(name): stop completes")
    for role in ["candidate", "interviewer"] {
      require(!received[role]!.isEmpty &&
        (overflow ? received[role]!.count < session!.pcm.produced[role]!.count : received[role] == session!.pcm.produced[role]),
        "\(name): \(role) \(overflow ? "loss detected" : "bytes complete and ordered")")
    }
    require(stoppedBytes == received.values.reduce(0) { $0 + $1.count }, "\(name): all tail PCM precedes stop marker")
    require(overflow ? errors.count == 2 && errors.contains(where: { $0.hasPrefix("麦克风") }) && errors.contains(where: { $0.hasPrefix("系统") }) : errors.isEmpty,
      "\(name): \(overflow ? "each affected stream reports a gap" : "no gap or tail error")")
    let before = received
    try await Task.sleep(for: .milliseconds(80))
    require(before == received, "\(name): no PCM after stop")
    await store.disconnect()
  }
  @MainActor static func main() {
    _ = NSApplication.shared
    let identity = Credentials.query()
    require(identity[kSecAttrService as String] as? String == "com.siyidu.sage.mac.connection",
      "rename preserves existing Keychain service")
    require(identity[kSecAttrAccount as String] as? String == "https://interview.siyidu.com",
      "new website still uses the existing saved login account")
    require(LocalFiles.root.lastPathComponent == "SageMac", "rename preserves the user data directory")
    require(AppStore.serviceURL == "https://cue.siyidu.com", "desktop connects to the Cue website")
    Task { @MainActor in
      do {
        try await scenario("normal")
        try await scenario("slow start", startDelay: .milliseconds(900))
        try await scenario("slow stop", stopDelay: .milliseconds(900))
        try await scenario("menu and drag tracking", mode: .eventTracking)
        try await scenario("modal panel", mode: .modalPanel)
        try await scenario("real overflow", overflow: true)
        if CommandLine.arguments.count == 1 {
          try await cancelledStart()
          try await serverStopThenRestart()
          try await remoteReceipts()
        }
        print("\(checked) native audio delivery checks passed (synthetic, offline)")
        exit(0)
      } catch { fputs("FAIL \(error)\n", stderr); exit(1) }
    }
    RunLoop.main.run()
  }

  @MainActor static func remoteReceipts() async throws {
    let socket = ControlSocket()
    let link = SocketLink(url: URL(string: "wss://example.invalid/capture/socket")!, token: "synthetic", role: "desktop", connectionFactory: { _ in socket })
    var shotCalls = 0, failShot = false, failUpload = false, uploaded = 0
    var heldCapture: CheckedContinuation<JSON, Error>?
    var holdCapture = false
    var uploadEnds: [CheckedContinuation<JSON, Error>] = []
    let domain = "cue-test-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: domain)!
    defer { defaults.removePersistentDomain(forName: domain) }
    let store = AppStore(capture: CaptureController { sink, _ in SyntheticSession(sink: sink, stopDelay: .zero) }, connection: link, screenshot: {
      shotCalls += 1
      if holdCapture { return try await withCheckedThrowingContinuation { heldCapture = $0 } }
      if failShot { throw CueError("录屏权限未开启") }
      return ["request_id": "shot-\(shotCalls)", "image_data": "synthetic-original"]
    }, upload: { shot in
      uploaded += 1
      if failUpload { throw CueError("网络中断") }
      return try await withCheckedThrowingContinuation { uploadEnds.append($0) }
    }, diagnosticDefaults: defaults)
    let model = ChatModel(store: store, defaults: defaults)
    model.allowRemote = true
    var asked: [JSON] = [], marked: [JSON] = [], tailFailure = false
    store.onEvent = { event in
      if event["type"] as? String == "audio_control", let value = event["value"] as? JSON {
        if value["type"] as? String == "start" { socket.localStart(store) }
        if value["type"] as? String == "ask", let id = value["id"] as? String, let images = value["images"] as? [String] {
          marked.append(value)
          Task {
            do { try await model.waitForImages(id, images); asked.append(value) }
            catch { model.handle(["type": "error", "id": id, "detail": error.localizedDescription]) }
          }
        }
        if value["type"] as? String == "stop", tailFailure { store.transcriptionState(["type": "transcription_tail", "detail": "最后一句尚未保存，正在重试。"]) }
      } else { model.handle(event) }
    }
    func wait(_ condition: () -> Bool) async throws {
      for _ in 0..<200 { if condition() { return }; try await Task.sleep(for: .milliseconds(10)) }
      throw CueError("Native remote test timed out")
    }
    try await wait { link.ready }
    model.handle(["type": "session_ready", "remote": true, "generation": "native-test"])
    func command(_ id: String, _ type: String, extra: JSON = [:], generation: String = "native-test", expires: Double = Date().timeIntervalSince1970 * 1000 + 15000) {
      var value: JSON = ["id": id, "type": type, "generation": generation, "expires": expires]
      value.merge(extra) { _, new in new }
      model.handle(["type": "remote_command", "command": value])
    }
    func receipt(_ id: String) -> JSON? { socket.sent.first { $0["type"] as? String == "remote_result" && $0["id"] as? String == id } }
    command("old", "shot", generation: "old"); command("expired", "shot", expires: 0)
    try await wait { receipt("expired") != nil }
    require(shotCalls == 0 && receipt("expired")?["ok"] as? Bool == false, "stale/expired remote cannot capture")
    for n in 1...3 {
      command("capture-\(n)", "shot")
      try await wait { shotCalls == n && !model.working }
      require(receipt("capture-\(n)") == nil, "capture alone cannot report success")
    }
    require(model.uploading == 3 && model.selected.isEmpty && uploaded == 1, "three originals queue sequentially without blocking capture")
    command("answer", "ask", extra: ["text": "follow-up", "effort": "low"])
    try await wait { receipt("answer") != nil }
    require(receipt("answer")?["answer"] as? String == model.pending && asked.isEmpty && marked.first?["id"] as? String == model.pending, "ask reserves an id while waiting for all uploads")
    let originalAnswer = model.pending
    command("wrong-target", "cancel", extra: ["answer": "previous"])
    try await wait { receipt("wrong-target") != nil }
    require(model.pending == originalAnswer && receipt("wrong-target")?["ok"] as? Bool == false, "late cancel leaves the clicked answer alone")
    command("cancel", "cancel", extra: ["answer": originalAnswer]); try await wait { receipt("cancel") != nil }
    require(model.pending.isEmpty, "cancel interrupts upload-waiting answer")
    model.text = "local question"; model.ask()
    for n in 1...3 {
      try await wait { !uploadEnds.isEmpty }
      uploadEnds.removeFirst().resume(returning: ["id": "capture-\(n)", "created": Date().timeIntervalSince1970 * 1000])
    }
    try await wait { asked.count == 1 }
    require(asked[0]["images"] as? [String] == ["capture-1", "capture-2", "capture-3"], "native answer waits and includes all three uploads")
    model.handle(["type":"answer", "message":["id":model.pending,"text":"local question","status":"completed","context":"{}"]])
    command("remove", "unselect", extra:["image":"capture-2"]); try await wait { receipt("remove") != nil }
    require(model.selected == ["capture-1", "capture-3"], "web unselect changes desktop attachments")
    command("remote-answer", "ask", extra:["text":"remote question","effort":"low"])
    try await wait { asked.count == 2 && receipt("remote-answer") != nil }
    require(asked[1]["text"] as? String == "remote question" && asked[1]["effort"] as? String == "low", "web answer uses native ordered ask path with supplied text and effort")
    model.handle(["type":"answer", "message":["id":model.pending,"text":"remote question","status":"completed","context":"{}"]])
    failUpload = true
    command("failed-upload", "shot"); try await wait { !model.uploadError.isEmpty }
    require(receipt("failed-upload") == nil && model.uploading == 1, "upload failure retains captured original")
    model.ask(); try await Task.sleep(for:.milliseconds(20))
    require(asked.count == 2, "failed upload blocks answer")
    model.askWithSavedImages()
    try await wait { asked.count == 3 }
    require(asked.last?["images"] as? [String] == ["capture-1", "capture-3"] && model.uploading == 1,
      "explicit fallback uses only confirmed images and retains the failed original")
    model.handle(["type":"answer", "message":["id":model.pending,"status":"completed","context":"{}"]])
    failUpload = false; model.retryUploads(); try await wait { !uploadEnds.isEmpty }
    uploadEnds.removeFirst().resume(returning:["id":"failed-upload"]); try await wait { model.uploading == 0 }
    require(model.selected.contains("failed-upload"), "manual upload retry preserves shot")
    failShot = true
    command("failure", "shot"); try await wait { receipt("failure") != nil }
    require(receipt("failure")?["ok"] as? Bool == false, "capture failure reports failure")
    command("start", "start"); try await wait { receipt("start") != nil }
    require(model.audio == "active", "remote start")
    command("stop", "stop"); try await wait { receipt("stop") != nil }
    require(model.audio == "idle", "remote stop")
    command("start-again", "start"); try await wait { receipt("start-again") != nil }; tailFailure = true
    store.transcriptionLog(["stage": "connection", "code": "openai_closed", "close_code": 1006])
    command("stop-failed", "stop"); try await wait { receipt("stop-failed") != nil }
    require(receipt("stop-failed")?["ok"] as? Bool == true && model.error.contains("尚未保存"), "local stop succeeds and tail save failure is separate")
    let stops = defaults.array(forKey: "cue.recentRecordingStops") as? [JSON] ?? []
    require(stops.compactMap { $0["reason"] as? String } == ["requested_stop", "openai_closed"] && stops.last?["close_code"] as? Int == 1006, "native stop log preserves the first reason and code for each recording")
    model.allowRemote = false
    command("disabled", "shot"); try await wait { receipt("disabled") != nil }
    require(receipt("disabled")?["ok"] as? Bool == false && shotCalls == 5, "disabled control cannot capture")
    // The user's MCP-only workflow never sends a Cue answer to clear selected.
    model.allowRemote = true
    failShot = false
    let asksBeforeCapture = asked.count
    for n in 6...17 {
      command("continuous-\(n)", "shot")
      try await wait { !uploadEnds.isEmpty }
      require(receipt("continuous-\(n)") == nil, "receipt waits for original storage")
      uploadEnds.removeFirst().resume(returning: ["id": "continuous-\(n)"])
      require(receipt("continuous-\(n)") == nil, "server owns successful screenshot receipts")
      try await wait { model.uploading == 0 }
    }
    require(asked.count == asksBeforeCapture && uploaded == 17, "continuous capture uploads every image without generating an answer")
    require(model.selected == (10...17).map { "continuous-\($0)" }, "Cue answer attachments keep the latest eight saved originals")
    // A burst beyond eight retains all originals while the first upload waits.
    for n in 18...27 {
      command("queued-\(n)", "shot")
      try await wait { shotCalls == n && !model.working }
      require(receipt("queued-\(n)") == nil, "queued originals have no successful receipt")
    }
    require(shotCalls == 27 && model.uploading == 10, "all ten burst captures remain queued")
    for n in 18...27 {
      try await wait { !uploadEnds.isEmpty }
      uploadEnds.removeFirst().resume(returning: ["id": "queued-\(n)"])
    }
    try await wait { model.uploading == 0 }
    command("before-question", "shot")
    command("batch-question", "ask")
    command("after-question", "shot")
    let pages = marked.last?["images"] as? [String] ?? []
    require(pages.last == "before-question" && !pages.contains("after-question"), "remote answer fixes selected pages before the next command in the batch")
    try await wait { !uploadEnds.isEmpty }
    uploadEnds.removeFirst().resume(returning: ["id": "before-question"])
    try await wait { asked.last?["id"] as? String == model.pending && !uploadEnds.isEmpty }
    require(model.uploading == 1, "an upload from the next question does not delay the preceding answer")
    uploadEnds.removeFirst().resume(returning: ["id": "after-question"])
    try await wait { model.uploading == 0 }
    try await wait { socket.sent.contains { $0["type"] as? String == "remote_state" && $0["version"] as? Int == 3 } }
    for wrong in ["unrelated", ""] {
      command("check-id-" + String(wrong.count), "shot")
      try await wait { !uploadEnds.isEmpty }
      uploadEnds.removeFirst().resume(returning: ["id": wrong])
      try await wait { !model.uploadError.isEmpty }
      require(model.uploading == 1 && !model.selected.contains(wrong), "mismatched receipt retains original")
      model.retryUploads()
      try await wait { !uploadEnds.isEmpty }
      let expected = "check-id-" + String(wrong.count)
      uploadEnds.removeFirst().resume(returning: ["id": expected])
      try await wait { model.uploading == 0 }
      require(model.selected.contains(expected), "only retry with matching ID releases original")
    }
    model.handle(["type":"answer", "message":["id":model.pending,"status":"completed","context":"{}"]])
    command("record", "start")
    try await wait { model.audio == "active" }
    holdCapture = true
    command("slow", "shot")
    try await wait { heldCapture != nil }
    let sentBefore = asked.count
    command("needs-slow", "ask")
    command("stop-during-shot", "stop")
    try await wait { receipt("stop-during-shot") != nil }
    require(model.audio == "idle" && receipt("stop-during-shot")?["ok"] as? Bool == true, "remote stop preempts a delayed capture")
    heldCapture?.resume(throwing: CueError("capture denied"))
    try await wait { model.pending.isEmpty || asked.count > sentBefore }
    require(model.pending.isEmpty && asked.count == sentBefore, "failed capture never releases an ask with a missing original")
    model.handle(["type":"started"])
    for _ in 0..<10 {
      model.caption(["item":"active","text":"speech"])
      try await Task.sleep(for: .milliseconds(80))
    }
    require(socket.sent.last(where: { $0["type"] as? String == "remote_state" })?["phase"] as? String == "active", "continuous captions do not starve control reports")
    model.handle(["type":"stopped"])
    await store.disconnect()
  }

  /// A server-ended recording (upstream failure, replacement) is never drained
  /// by the client, so its mailbox keeps a tail. The next start's prepared-phase
  /// drain must not forward that old audio into the new upstreams.
  @MainActor static func serverStopThenRestart() async throws {
    let socket = ControlSocket()
    // With real latency the start loop is asleep when `started` arrives, so the
    // drain timer runs in prepared before the new mailbox is published.
    socket.startedDelay = .milliseconds(10)
    let link = SocketLink(url: URL(string: "wss://example.invalid/capture/socket")!, token: "synthetic", role: "desktop", connectionFactory: { _ in socket })
    var sessions: [SyntheticSession] = []
    let capture = CaptureController { sink, _ in
      let created = SyntheticSession(sink: sink, stopDelay: .milliseconds(60))
      sessions.append(created)
      return created
    }
    let store = AppStore(capture: capture, connection: link)
    var received = ["candidate": Data(), "interviewer": Data()]
    store.onEvent = { event in
      switch event["type"] as? String {
      case "pcm":
        let role = event["role"] as! String
        received[role]!.append(Data(base64Encoded: event["data"] as! String)!)
      case "audio_control":
        if (event["value"] as? JSON)?["type"] as? String == "start" { socket.localStart(store) }
      default: break
      }
    }
    for _ in 0..<100 where !link.ready { try await Task.sleep(for: .milliseconds(10)) }
    try await store.audio(true)
    try await Task.sleep(for: .milliseconds(200))
    store.transcriptionState(["type": "stopped"])
    for _ in 0..<100 where store.phase != "idle" { try await Task.sleep(for: .milliseconds(10)) }
    // Native stop (60 ms) finishes while the old producer keeps writing its tail.
    try await Task.sleep(for: .milliseconds(200))
    require(store.phase == "idle" && !capture.isPrepared, "server stop: capture idle without a client drain")
    received = ["candidate": Data(), "interviewer": Data()]
    try await store.audio(true)
    try await Task.sleep(for: .milliseconds(200))
    try await store.audio(false)
    require(sessions.count == 2, "server stop then restart: second native session started")
    for role in ["candidate", "interviewer"] {
      require(!received[role]!.isEmpty && received[role] == sessions[1].pcm.produced[role],
        "server stop then restart: \(role) carries only the new recording")
    }
    await store.disconnect()
  }

  @MainActor static func cancelledStart() async throws {
    let socket = ControlSocket()
    let link = SocketLink(url: URL(string: "wss://example.invalid/capture/socket")!, token: "synthetic", role: "desktop", connectionFactory: { _ in socket })
    var session: SyntheticSession?
    let capture = CaptureController { sink, _ in
      let created = SyntheticSession(sink: sink, stopDelay: .zero)
      session = created
      try await Task.sleep(for: .milliseconds(350))
      return created
    }
    let store = AppStore(capture: capture, connection: link)
    var started = 0
    var delivered = 0
    store.onEvent = { event in
      if event["type"] as? String == "started" { started += 1 }
      if event["type"] as? String == "pcm" { delivered += 1 }
      if event["type"] as? String == "audio_control",
        (event["value"] as? JSON)?["type"] as? String == "start" { socket.localStart(store) }
    }
    for _ in 0..<100 where !link.ready { try await Task.sleep(for: .milliseconds(10)) }
    let pending = Task { try await store.audio(true) }
    for _ in 0..<100 where session == nil { try await Task.sleep(for: .milliseconds(10)) }
    try await store.audio(false)
    _ = try? await pending.value
    require(started == 0 && store.phase == "idle", "cancel during start: late completion cannot restart audio")
    require(!capture.isPrepared, "cancel during start: native session stopped")
    let before = delivered
    try await Task.sleep(for: .milliseconds(100))
    require(before == delivered, "cancel during start: no late PCM is forwarded")
    await store.disconnect()
  }
}
