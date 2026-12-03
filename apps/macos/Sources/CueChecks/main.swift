import Foundation
import CueCore

var checked = 0
func check(_ condition: @autoclosure () -> Bool, _ name: String) {
  guard condition() else {
    fputs("FAIL \(name)\n", stderr)
    exit(1)
  }
  checked += 1
  print("PASS \(name)")
}
for value in [
  "https://cue.siyidu.com", "http://127.0.0.1:8000", "http://localhost:8000",
  "http://[::1]:8000",
] {
  check((try? ServerAddress(value)) != nil, "allowed server \(value)")
}
for value in [
  "http://example.com", "https://user:password@example.com", "https://example.com/?token=abc",
  "https://example.com/path", "file:///tmp/foo", "https://example.com/#secret",
] {
  check((try? ServerAddress(value)) == nil, "rejected unsafe origin")
}
let address = try ServerAddress("https://cue.siyidu.com")
let socket = address.socket()
check(socket.scheme == "wss" && socket.query == nil, "websocket credentials never in URL")
check(socket.path == "/capture/socket", "capture uses one fixed socket endpoint")
// Exhaust every sequence of four frame sizes at eight mailbox capacities, including sub-sample limits.
func pcmQueueProperties() -> Bool {
  for capacity in [-1, 0, 1, 2, 3, 4, 8, 16] {
    for trace in 0..<256 {
      var queue = PCMQueue(capacity: capacity)
      var frames: [Data] = []
      var submitted = 0
      for position in 0..<4 {
        let length = [0, 2, 6, 18][(trace >> (2 * position)) & 3]
        let data = Data((0..<length).map { UInt8(position * 32 + $0) })
        queue.append(data)
        submitted += length
        let limit = max(0, capacity) / 2 * 2
        if !data.isEmpty && limit > 0 { frames.append(Data(data.suffix(limit))) }
      }
      // Retained audio is the longest suffix of complete (size-limited) frames that fits.
      var kept: [Data] = []
      var bytes = 0
      for frame in frames.reversed() {
        if bytes + frame.count > capacity { break }
        bytes += frame.count
        kept.insert(frame, at: 0)
      }
      let batch = queue.drain()
      guard batch.frames == kept && batch.droppedBytes == submitted - bytes else {
        print("PCM order or accounting, capacity \(capacity), trace \(trace)")
        return false
      }
      let empty = queue.drain()
      guard empty.frames.isEmpty && empty.droppedBytes == 0 else { return false }
    }
  }
  return true
}
check(pcmQueueProperties(), "PCM order, bounded capacity, byte accounting and drain across 2,048 traces")
check(
  (try? SiteCredentials(#"{"site":"a","device":"b"}"#)) != nil,
  "Sites credentials decode without an API key")
check((try? SiteCredentials("legacy-token")) == nil, "legacy VPS credential is never sent to Sites")
print("\(checked) offline checks passed")
@MainActor final class TestSocket: SocketConnection {
  var maximumMessageSize = 0
  var closeCode = URLSessionWebSocketTask.CloseCode.invalid
  var receivedReady = false
  var sent: [String] = []
  var receiver: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
  func resume() {}
  func cancel(with code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    closeCode = code
    receiver?.resume(throwing: CueError("closed"))
    receiver = nil
  }
  func send(_ message: URLSessionWebSocketTask.Message) async throws {
    switch message {
    case .data(let d): sent.append("pcm:\(d.first!)")
    case .string(let text):
      let value = try JSONSerialization.jsonObject(with: Data(text.utf8)) as! JSON
      sent.append(value["type"] as! String)
    @unknown default: break
    }
  }
  func receive() async throws -> URLSessionWebSocketTask.Message {
    if !receivedReady {
      receivedReady = true
      return .string("{\"type\":\"session_ready\",\"protocol\":\"cue-chat-v4\"}")
    }
    return try await withCheckedThrowingContinuation { receiver = $0 }
  }
}
@MainActor func transportChecks() async throws {
  let fake = TestSocket()
  var connections = 0
  let link = SocketLink(
    url: URL(string: "wss://example.com/capture/socket")!, token: "test", role: "desktop",
    connectionFactory: { _ in
      connections += 1
      return fake
    })
  link.start()
  for _ in 0..<100 {
    if link.ready { break }
    await Task.yield()
  }
  check(link.ready && fake.sent == ["authenticate"], "connection does not start audio or ask")
  try link.enqueue(["type": "utterance", "stream": "interviewer"])
  try link.enqueue(["type": "utterance", "stream": "candidate"])
  try link.enqueue(["type": "ask"])
  try link.enqueue(["type": "utterance"])
  for _ in 0..<100 {
    if fake.sent.count == 5 { break }
    await Task.yield()
  }
  check(
    fake.sent == ["authenticate", "utterance", "utterance", "ask", "utterance"],
    "both ASR commits precede ask and later transcription events")
  fake.receiver?.resume(returning: .string("{\"type\":\"replaced\"}"))
  fake.receiver = nil
  for _ in 0..<100 {
    if !link.ready { break }
    await Task.yield()
  }
  check(!link.ready && connections == 1, "replaced client exits without reclaiming capture")
  check(
    (try? link.enqueue(["type": "ask"])) == nil && fake.sent.count == 5,
    "closed connection cannot retransmit a request")
  link.close()
}
try await transportChecks()
print("\(checked) total offline checks passed")
