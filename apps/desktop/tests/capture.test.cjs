const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

function compile(relativePath, globals = {}) {
  const filename = path.join(__dirname, "..", relativePath);
  const exports = {};
  const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(output, { exports, Int16Array, ArrayBuffer, AbortController, URL, ...globals }, { filename });
  return exports;
}

function timers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    tasks,
    setTimeout(fn) { const id = nextId++; tasks.set(id, fn); return id; },
    clearTimeout(id) { tasks.delete(id); },
    setInterval(fn) { const id = nextId++; tasks.set(id, fn); return id; },
    clearInterval(id) { tasks.delete(id); },
  };
}

for (const type of ["ask"])
test(`Windows ${type} flushes both worklets before its marker and holds later PCM`, async () => {
  const events = [], calls = [], handles = new Map();
  let stopComplete = true;
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = 0; this.bufferedAmount = 0;
      queueMicrotask(() => { this.readyState = 1; this.onopen(); });
    }
    send(raw) {
      const value = JSON.parse(raw);
      if (value.type === "authenticate") this.emit({ type: "session_ready", protocol: "cue-chat-v4" });
      if (value.type === "start") this.emit({ type: "started" });
      if (value.type === "stop") this.emit({ type: "stopped", complete: stopComplete });
    }
    emit(value) { this.onmessage({ data: JSON.stringify(value) }); }
    close() { this.readyState = 3; }
  }
  // Timers must not keep the test process alive: the web-command pickup
  // keeps polling for as long as the connection is open.
  const later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; };
  const window = { cueCaptureHost: { origin: "https://synthetic.invalid", connect: async () => {},
    request: async () => ({ connected: false, commands: [] }) },
    setInterval: () => 1, setTimeout: later, addEventListener() {} };
  const bytes = (n) => new Int16Array([n]).buffer;
  compile("src/captureClient.ts", { window, WebSocket: Socket, setTimeout: later,
    setInterval: () => 1, clearInterval() {}, clearTimeout() {},
    require(name) {
      if (name.endsWith("audioCapture")) return {
        requestCaptureStream: async (role) => ({ role, getTracks: () => [] }),
        startLocalAudioCapture: ({ stream, onChunk }) => {
          const h = { onChunk, stop() {}, finish: async () => stopComplete,
            flush: () => new Promise((resolve, reject) => { h.rejectFlush = reject; h.flushTail = (n) => { onChunk(bytes(n)); resolve(); }; }) };
          handles.set(stream.role, h); return h;
        },
      };
      if (name.endsWith("bridge")) return { receive: (e) => events.push(e) };
      if (name.endsWith("directTranscription")) return { directTranscription: (send) => ({
        handle: () => false, reset() {}, start: async () => {}, stop: () => {},
        pcm: (role, data) => calls.push(`${role}:${new Int16Array(data)[0]}`),
        control: (value) => { calls.push(value.type); send(value); },
      }) };
      throw Error(name);
    },
  });
  await window.cue.connect();
  await window.cue.audio(true);
  const mark = window.cue.command({ type, id: "question", images: [] });
  handles.get("interviewer").flushTail(1);
  await new Promise(setImmediate);
  handles.get("interviewer").onChunk(bytes(3));
  assert.deepEqual(calls, ["interviewer:1"]);
  handles.get("candidate").flushTail(2);
  await mark;
  assert.deepEqual(calls, ["interviewer:1", "candidate:2", type, "interviewer:3"]);
  const interrupted = window.cue.command({ type, id: "cancel-flush", images: [] });
  await window.cue.command({ type: "cancel", id: "cancel-flush" });
  handles.get("interviewer").flushTail(4);
  handles.get("candidate").flushTail(5);
  await assert.rejects(interrupted, /取消/);
  const rejected = window.cue.command({ type, id: "failed-flush", images: [] });
  handles.get("candidate").rejectFlush(Error("flush failed"));
  await assert.rejects(rejected, /flush failed/);
  handles.get("interviewer").flushTail(6);
  await new Promise(setImmediate);
  handles.get("interviewer").onChunk(bytes(7));
  assert.equal(calls.at(-1), "interviewer:7");
  assert.equal(calls.filter(item => item === "ask").length, 1);
  await window.cue.audio(false);
  assert.equal(events.at(-1).type, "stopped");
  await window.cue.audio(true);
  stopComplete = false;
  await window.cue.audio(false);
  assert(events.some(e => /本机音频收尾失败/.test(e.detail)));
});

function audioFixture({ addModule = () => Promise.resolve() } = {}) {
  let now = 0;
  class Track extends EventTarget {
    constructor(kind = "audio") { super(); this.kind = kind; this.muted = false; this.readyState = "live"; this.stops = 0; }
    stop() { this.readyState = "ended"; this.stops++; }
    mute(value) { this.muted = value; this.dispatchEvent(new Event(value ? "mute" : "unmute")); }
    end() { this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
  }
  class Stream {
    constructor(tracks) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks.filter((track) => track.kind === "audio"); }
  }
  class Context extends EventTarget {
    static all = [];
    constructor() { super(); this.state = "running"; this.sampleRate = 24000; this.audioWorklet = { addModule }; this.processor = null; Context.all.push(this); }
    get currentTime() { return now / 1000; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    resume() { this.setState("running"); return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
    setState(state) { this.state = state; this.dispatchEvent(new Event("statechange")); }
    frame(age = 0) { this.processor.port.onmessage?.({ data: { pcm: new ArrayBuffer(2048), endTime: this.currentTime - age } }); }
  }
  class WorkletNode {
    constructor(context, name, options) { this.port = { close() {} }; this.options = options; context.processor = this; }
    connect() {}
    disconnect() {}
  }
  const clock = timers();
  const module = compile("src/audioCapture.ts", {
    MediaStream: Stream, AudioContext: Context, AudioWorkletNode: WorkletNode,
    document: { baseURI: "file:///application/dist/index.html" }, window: clock, Date: { now: () => now },
  });
  return { Track, Stream, Context, clock, module, advance: (milliseconds) => { now += milliseconds; } };
}

test("display capture lowers video overhead while retaining the video track", async () => {
  let constraints;
  const track = { stops: 0, stop() { this.stops++; } };
  const stream = { getAudioTracks: () => [{}], getTracks: () => [track] };
  const { requestCaptureStream } = compile("src/audioCapture.ts", { navigator: { mediaDevices: {
    async getDisplayMedia(options) { constraints = options; return stream; },
  } } });
  assert.equal(await requestCaptureStream("interviewer"), stream);
  assert.deepEqual(JSON.parse(JSON.stringify(constraints)), {
    audio: true, video: { frameRate: { max: 1 }, width: { max: 64 }, height: { max: 64 } },
  });
  assert.equal(track.stops, 0);
});

test("ordinary silence remains healthy; mute/unmute has separate recoverable state", async () => {
  const fixture = audioFixture();
  const track = new fixture.Track();
  const states = [], chunks = [];
  let ended = 0;
  const handle = fixture.module.startLocalAudioCapture({
    stream: new fixture.Stream([track]), onChunk: (chunk) => chunks.push(chunk),
    onHealthChange: (state) => states.push(state), onEnded: () => ended++,
  });
  const context = fixture.Context.all[0];
  assert.equal(handle.getHealth().phase, "interrupted");
  await Promise.resolve();
  for (let index = 0; index < 10; index++) { fixture.advance(500); context.frame(); }
  assert.equal(handle.getHealth().phase, "ready");
  assert.equal(chunks.length, 10);
  assert(new Int16Array(chunks[0]).every((sample) => sample === 0));
  track.mute(true);
  context.frame();
  assert.equal(handle.getHealth().phase, "muted");
  assert.equal(chunks.length, 10);
  assert.equal(ended, 0);
  track.mute(false);
  context.frame();
  assert.equal(handle.getHealth().phase, "ready");
  assert.equal(chunks.length, 11);
  assert.equal(states.filter((state) => state.phase === "error").length, 0);
  handle.stop();
  assert.equal(fixture.clock.tasks.size, 0);
});

test("AudioContext suspension and missing PCM callbacks are visible and can recover", async () => {
  const fixture = audioFixture();
  const track = new fixture.Track();
  const handle = fixture.module.startLocalAudioCapture({ stream: new fixture.Stream([track]), onChunk() {} });
  const context = fixture.Context.all[0];
  await Promise.resolve();
  context.frame();
  context.setState("suspended");
  assert.equal(handle.getHealth().phase, "interrupted");
  context.setState("running");
  assert.equal(handle.getHealth().phase, "ready");
  fixture.advance(4000);
  for (const callback of fixture.clock.tasks.values()) callback();
  assert.equal(handle.getHealth().phase, "interrupted");
  context.frame();
  assert.equal(handle.getHealth().phase, "ready");
  handle.stop();
});

test("one ended media source does not stop an independent source and notifies once", async () => {
  const fixture = audioFixture();
  const first = new fixture.Track(), second = new fixture.Track();
  let ended = 0;
  const a = fixture.module.startLocalAudioCapture({ stream: new fixture.Stream([first]), onChunk() {}, onEnded: () => ended++ });
  const b = fixture.module.startLocalAudioCapture({ stream: new fixture.Stream([second]), onChunk() {} });
  await Promise.resolve();
  fixture.Context.all.forEach((context) => context.frame());
  first.end(); first.end();
  assert.equal(ended, 1);
  assert.equal(a.getHealth().phase, "error");
  assert.equal(b.getHealth().phase, "ready");
  assert.equal(second.stops, 0);
  a.stop(); b.stop();
});

test("worklet startup failure and processor crashes remain visible until capture is replaced", async () => {
  const fixture = audioFixture({ addModule: () => Promise.reject(new Error("missing asset")) });
  const handle = fixture.module.startLocalAudioCapture({ stream: new fixture.Stream([new fixture.Track()]), onChunk() {} });
  await new Promise(setImmediate);
  for (const callback of fixture.clock.tasks.values()) callback();
  assert.equal(handle.getHealth().phase, "error");
  handle.stop();
  const healthy = audioFixture();
  const other = healthy.module.startLocalAudioCapture({ stream: new healthy.Stream([new healthy.Track()]), onChunk() {} });
  await Promise.resolve();
  const context = healthy.Context.all[0];
  context.frame();
  context.processor.onprocessorerror();
  context.frame();
  assert.equal(other.getHealth().phase, "error");
  other.stop();
});

test("stopping during worklet load cannot revive capture; stale queued PCM is discarded", async () => {
  let finish;
  const fixture = audioFixture({ addModule: () => new Promise((resolve) => { finish = resolve; }) });
  const track = new fixture.Track();
  const handle = fixture.module.startLocalAudioCapture({ stream: new fixture.Stream([track]), onChunk() {} });
  handle.stop();
  finish();
  await Promise.resolve();
  assert.equal(fixture.Context.all[0].processor, null);
  assert.equal(track.stops, 1);
  const healthy = audioFixture();
  const chunks = [];
  const other = healthy.module.startLocalAudioCapture({ stream: new healthy.Stream([new healthy.Track()]), onChunk: (chunk) => chunks.push(chunk) });
  await Promise.resolve();
  const context = healthy.Context.all[0];
  context.frame(2);
  assert.equal(other.getHealth().phase, "interrupted");
  assert.equal(chunks.length, 0);
  context.frame();
  assert.equal(chunks.length, 1);
  assert.equal(other.getHealth().phase, "ready");
  assert.equal(context.processor.options.channelCountMode, "explicit");
  assert.equal(context.processor.options.channelCount, 1);
  other.stop();
});

test("native worklet converts and clamps PCM across variable render block sizes", () => {
  let Processor;
  const messages = [];
  const scope = {
    Int16Array, currentTime: 2, sampleRate: 24000,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: (data, transfers) => messages.push({ data, transfers }) }; } },
    registerProcessor(name, klass) { assert.equal(name, "cue-pcm"); Processor = klass; },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../public/pcm-worklet.js"), "utf8"), scope);
  const processor = new Processor();
  assert.equal(processor.process([]), true);
  processor.process([[Float32Array.from([-2, -1, -0.5, 0, 0.5, 1, 2])]]);
  processor.process([[new Float32Array(1017).fill(0.25)]]);
  assert.equal(messages.length, 1);
  assert.deepEqual(Array.from(new Int16Array(messages[0].data.pcm).slice(0, 7)), [-32768, -32768, -16384, 0, 16383, 32767, 32767]);
  assert.equal(new Int16Array(messages[0].data.pcm)[1023], 8191);
  assert.equal(messages[0].transfers[0], messages[0].data.pcm);
  assert.equal(messages[0].data.endTime, 2 + 1017 / 24000);
  processor.process([[new Float32Array(2048)]]);
  assert.equal(messages.length, 3);
  assert.notEqual(messages[1].data.pcm, messages[2].data.pcm);
  processor.process([[new Float32Array(17).fill(0.5)]]);
  processor.port.onmessage({ data: { type: 'finish' } });
  assert.equal(messages[3].data.pcm.byteLength, 34);
  assert.equal(new Int16Array(messages[3].data.pcm)[0], 16383);
  assert.equal(messages[4].data.type, 'finished');
  assert.equal(processor.process([[new Float32Array(128)]]), false);
  assert.equal(messages.length, 5);
});

test('audio finish forwards the final PCM before closing the media', async () => {
  const f = audioFixture(), track = new f.Track(), chunks = [];
  const handle = f.module.startLocalAudioCapture({ stream: new f.Stream([track]), onChunk: pcm => chunks.push(pcm) });
  await Promise.resolve();
  const context = f.Context.all.at(-1);
  context.processor.port.postMessage = message => {
    assert.equal(message.type, 'finish');
    context.frame();
    assert.equal(track.stops, 0);
    context.processor.port.onmessage({ data: { type: 'finished' } });
  };
  assert.equal(await handle.finish(), true);
  assert.equal(chunks.length, 1);
  assert.equal(track.stops, 1);
  assert.equal(context.state, 'closed');
  handle.stop(); assert.equal(track.stops, 1);
});

test("Windows schedules a drain only while commands face socket backpressure", async () => {
  for (const count of [1, 3, 20]) {
    let socket;
    class Socket {
      static OPEN = 1;
      constructor() {
        socket = this;
        this.readyState = 1;
        this.bufferedAmount = 0;
        this.sent = [];
      }
      send(raw) {
        this.sent.push(JSON.parse(raw));
      }
    }
    const drains = new Map(),
      intervals = [],
      clock = {
        setTimeout(fn, ms) {
          assert.equal(ms, 10);
          drains.set(fn, fn);
          return fn;
        },
        setInterval(fn, ms) {
          intervals.push(ms);
          return fn;
        },
      };
    const window = {
      ...clock,
      addEventListener() {},
      cueCaptureHost: {
        origin: "https://synthetic.invalid",
        connect: async () => {},
        request: () => new Promise(() => {}),
      },
    };
    compile("src/captureClient.ts", {
      window,
      WebSocket: Socket,
      clearTimeout: (id) => drains.delete(id),
      clearInterval() {},
      require(name) {
        if (name.endsWith("directTranscription"))
          return {
            directTranscription: (send) => ({
              handle: () => false,
              control: send,
              reset() {},
            }),
          };
        if (name.endsWith("bridge")) return { receive() {} };
        if (name.endsWith("audioCapture")) return {};
        throw Error(name);
      },
    });
    await window.cue.connect();
    socket.onmessage({
      data: JSON.stringify({
        type: "session_ready",
        protocol: "cue-chat-v4",
        generation: "desk",
      }),
    });
    assert.deepEqual(intervals, [5000]);
    socket.bufferedAmount = 24000;
    for (let i = 0; i < count; i++)
      await window.cue.command({ type: "history", i });
    const runDrain = () => {
      assert.equal(drains.size, 1);
      const [fn] = drains.values();
      drains.delete(fn);
      fn();
    };
    runDrain();
    assert.equal(socket.sent.length, 0);
    socket.bufferedAmount = 0;
    runDrain();
    assert.deepEqual(
      socket.sent.map((v) => v.i),
      Array.from({ length: count }, (_, i) => i),
    );
    assert.equal(drains.size, 0);
  }
});

test("a late permission, startup or shutdown result cannot stop a later recording", async () => {
  for (const stage of ["interviewer", "candidate", "upstream", "shutdown"]) {
    const streams = [],
      live = new Set(),
      sockets = [],
      events = [],
      staleCallbacks = [];
    let attempt = 1,
      release,
      finishes = 0,
      directStops = 0;
    const gate = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    class Socket {
      static OPEN = 1;
      constructor() {
        this.readyState = 1;
        this.bufferedAmount = 0;
        sockets.push(this);
      }
      send() {}
      event(v) {
        this.onmessage({ data: JSON.stringify(v) });
      }
    }
    const window = {
      cueCaptureHost: {
        origin: "https://synthetic.invalid",
        connect: async () => {},
        request: () => new Promise(() => {}),
      },
      setInterval: () => 1,
      setTimeout: () => 1,
      addEventListener() {},
    };
    compile("src/captureClient.ts", {
      window,
      WebSocket: Socket,
      clearTimeout() {},
      clearInterval() {},
      require(name) {
        if (name.endsWith("bridge")) return { receive: (e) => events.push(e) };
        if (name.endsWith("directTranscription"))
          return {
            directTranscription: () => ({
              handle: () => false,
              reset() {},
              stop() {
                directStops++;
              },
              start: async () => {
                if (attempt === 1 && stage === "upstream") await gate();
              },
            }),
          };
        return {
          requestCaptureStream: async (role) => {
            const key = attempt + ":" + role,
              stream = {
                key,
                getTracks: () => [
                  {
                    stop() {
                      live.delete(key);
                    },
                  },
                ],
              };
            streams.push(stream);
            live.add(key);
            if (attempt === 1 && role === stage) await gate();
            return stream;
          },
          startLocalAudioCapture: ({ stream, onEnded }) => {
            staleCallbacks.push(onEnded);
            return {
              stop() {
                live.delete(stream.key);
              },
              async finish() {
                if (stage === "shutdown" && finishes++ === 0) await gate();
                live.delete(stream.key);
                return true;
              },
            };
          },
        };
      },
    });
    const connect = async () => {
      await window.cue.connect();
      sockets
        .at(-1)
        .event({
          type: "session_ready",
          protocol: "cue-chat-v4",
          generation: "desk",
        });
    };
    await connect();
    let pending;
    if (stage === "shutdown") {
      await window.cue.audio(true);
      pending = window.cue.audio(false);
      const socket = sockets.at(-1);
      socket.readyState = 3;
      socket.onclose();
      await connect();
    } else {
      pending = assert.rejects(window.cue.audio(true), /取消/);
      await new Promise(setImmediate);
      await window.cue.audio(false);
    }
    assert.equal(typeof release, "function");
    attempt = 2;
    await window.cue.audio(true);
    const stopCount = directStops;
    release();
    await pending;
    if (stage === "shutdown") staleCallbacks[0]();
    await new Promise(setImmediate);
    assert.deepEqual([...live].sort(), ["2:candidate", "2:interviewer"], stage);
    assert.equal(directStops, stopCount, stage);
    await window.cue.audio(false);
    assert.equal(live.size, 0);
  }
});
