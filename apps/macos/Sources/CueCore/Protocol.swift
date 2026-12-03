import Foundation

public typealias JSON = [String: Any]
public let protocolVersion = "cue-chat-v4"

public struct CueError: LocalizedError {
  public let message: String
  public init(_ message: String) { self.message = message }
  public var errorDescription: String? { message }
}

public struct ServerAddress: Equatable {
  public let url: URL
  public init(_ text: String) throws {
    guard let parts = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
      let host = parts.host?.lowercased(), !host.isEmpty,
      parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
      parts.path.isEmpty || parts.path == "/",
      parts.scheme == "https"
        || (parts.scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)),
      let url = parts.url
    else { throw CueError("服务器地址必须使用 HTTPS；仅本机开发允许 HTTP。") }
    self.url = url
  }
  public func endpoint(_ path: String) -> URL { URL(string: path, relativeTo: url)!.absoluteURL }
  public func socket() -> URL {
    var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
    parts.scheme = url.scheme == "https" ? "wss" : "ws"
    parts.path = "/capture/socket"
    return parts.url!
  }
}

/// Both connection credentials remain in Keychain, never in the app bundle or URL.
public struct SiteCredentials {
  public let site: String
  public let device: String
  public init(_ text: String) throws {
    let bytes = text.hasPrefix("{") ? Data(text.utf8) : Data(base64Encoded: text)
    guard let bytes, let value = try? JSONSerialization.jsonObject(with: bytes) as? JSON,
      let site = value["site"] as? String, !site.isEmpty,
      let device = value["device"] as? String, !device.isEmpty,
      !site.contains(where: { $0.isNewline }), !device.contains(where: { $0.isNewline })
    else { throw CueError("登录凭证格式无效，请重新配置 Cue。") }
    self.site = site
    self.device = device
  }
}

/// Exactly half a second of mono 24 kHz, 16-bit PCM. Overflow drops oldest frames.
public struct PCMQueue {
  public let capacity: Int
  private var bytes = 0
  private var droppedBytes = 0
  private var incoming: [Data] = []
  private var outgoing: [Data] = []
  public init(capacity: Int = 24_000) { self.capacity = max(0, capacity) }
  public mutating func append(_ data: Data) {
    guard !data.isEmpty else { return }
    let limit = capacity - capacity % 2
    let frame = data.count <= limit ? data : Data(data.suffix(limit))
    droppedBytes += data.count - frame.count
    guard !frame.isEmpty else { return }
    while frame.count > capacity - bytes {
      // Move each frame at most once before eviction; pop from the oldest end.
      if outgoing.isEmpty {
        swap(&outgoing, &incoming)
        outgoing.reverse()
      }
      let removed = outgoing.removeLast().count
      bytes -= removed
      droppedBytes += removed
    }
    incoming.append(frame)
    bytes += frame.count
  }
  public mutating func drain() -> (frames: [Data], droppedBytes: Int) {
    let result = (outgoing.isEmpty ? incoming : outgoing.reversed() + incoming, droppedBytes)
    incoming = []
    outgoing = []
    bytes = 0
    droppedBytes = 0
    return result
  }
}
