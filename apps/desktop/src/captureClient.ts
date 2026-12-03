import {
  requestCaptureStream,
  startLocalAudioCapture,
  type AudioCaptureHandle,
} from "./audioCapture";
import { receive, type Event } from "../../../packages/chat-ui/bridge";
import { directTranscription } from "./directTranscription";
const host = (window as any).cueCaptureHost;
if (host) {
  let socket: WebSocket | undefined,
    ready = false,
    stopped = false,
    phase = "idle",
    generation = 0;
  let heartbeat: number | undefined,
    retry: number | undefined,
    lastMessage = 0;
  let remoteEpoch = 0;
  let stopping: Promise<void> | undefined,
    marking: { id: string; held: Map<string, ArrayBuffer[]> } | undefined;
  const handles = new Map<string, AudioCaptureHandle>();
  const queue: string[] = [];
  const report = (detail: string) => receive({ type: "error", detail });
  const direct = directTranscription(
    send,
    (detail) => {
      report(detail);
      void stop().catch(() => endLocal());
    },
    // Interviewer captions stay in this window, never sent to the server.
    ({ role, item, text }) => {
      if (role === "interviewer") receive({ type: "caption", item, text });
    },
  );
  let drainTimer: number | undefined;
  function drain() {
    if (!ready || socket?.readyState !== WebSocket.OPEN) return;
    while (queue.length && socket.bufferedAmount < 24000)
      socket.send(queue.shift()!);
    if (queue.length && drainTimer === undefined)
      drainTimer = window.setTimeout(() => {
        drainTimer = undefined;
        drain();
      }, 10);
  }
  function send(value: Event) {
    if (!ready) throw Error("连接尚未就绪。");
    if (queue.length > 100) throw Error("连接积压。");
    queue.push(JSON.stringify(value));
    drain();
  }
  function pcm(role: string, data: ArrayBuffer) {
    const frames = marking?.held.get(role);
    if (frames) {
      frames.push(data);
      return;
    }
    try {
      direct.pcm(role, data);
    } catch (error) {
      report(String(error));
      void stop().catch(() => endLocal());
    }
  }
  function endLocal() {
    direct.reset();
    generation++;
    stopping = undefined;
    marking = undefined;
    handles.forEach((h) => h.stop());
    handles.clear();
    phase = "idle";
  }
  async function open() {
    await host.connect();
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING)
    )
      return;
    stopped = false;
    const url = new URL("/capture/socket", host.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const current = new WebSocket(url);
    socket = current;
    current.binaryType = "arraybuffer";
    current.onopen = () =>
      current.send(
        JSON.stringify({ type: "authenticate", protocol: "cue-chat-v4" }),
      );
    current.onmessage = (e) => {
      if (socket !== current) return;
      lastMessage = Date.now();
      const value = JSON.parse(e.data);
      if (direct.handle(value)) return;
      if (value.type === "session_ready") {
        if (value.protocol !== "cue-chat-v4") {
          stopped = true;
          current.close();
          return;
        }
        ready = true;
        // Web commands are claimed over HTTPS while the page is open.
        void pollRemote(value.generation, ++remoteEpoch);
      }
      if (value.type === "started") phase = "active";
      if (value.type === "replaced") {
        stopped = true;
        endLocal();
        current.close();
      }
      receive(value);
    };
    current.onclose = () => {
      if (socket !== current) return;
      ready = false;
      direct.handle({ type: "disconnected" });
      remoteEpoch++;
      endLocal();
      queue.length = 0;
      clearTimeout(drainTimer);
      drainTimer = undefined;
      clearInterval(heartbeat);
      receive({
        type: "disconnected",
        detail: stopped ? "此连接已被替换" : "连接中断，正在恢复…",
      });
      if (!stopped)
        retry = window.setTimeout(
          () => void open().catch((e) => report(String(e))),
          2500,
        );
    };
    lastMessage = Date.now();
    clearInterval(heartbeat);
    heartbeat = window.setInterval(() => {
      if (Date.now() - lastMessage > 25000) {
        current.close();
        return;
      }
      if (ready) send({ type: "ping" });
    }, 5000);
  }
  async function pollRemote(owner: string, epoch: number) {
    while (ready && epoch === remoteEpoch && !stopped) {
      let delay = 3000;
      try {
        const reply = await host.request("/capture/remote", "POST", {
          generation: owner,
        });
        if (!ready || epoch !== remoteEpoch || stopped) return;
        delay = reply.connected ? 500 : 3000;
        receive({ type: "remote", connected: reply.connected });
        for (const command of reply.commands ?? [])
          receive({ type: "remote_command", command });
      } catch {
        /* No replay after an uncertain claim. */
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  async function stop() {
    if (stopping) return stopping;
    const epoch = ++generation;
    releaseMark();
    phase = "stopping";
    const finishing = [...handles.values()].map(async (h) => {
      try {
        return await h.finish();
      } catch {
        h.stop();
        return false;
      }
    });
    stopping = Promise.all(finishing).then((results) => {
      if (generation !== epoch) return;
      handles.clear();
      stopping = undefined;
      phase = "idle";
      direct.stop();
      receive({ type: "stopped" });
      if (results.includes(false))
        report("本机音频收尾失败，最后一段声音可能缺失。");
    });
    return stopping;
  }
  async function audio(start: boolean) {
    if (!start) return stop();
    if (phase !== "idle" || !ready) throw Error("连接未就绪或转录已开启。");
    phase = "starting";
    const epoch = ++generation;
    const streams = new Map<string, MediaStream>();
    try {
      for (const role of ["interviewer", "candidate"] as const) {
        streams.set(role, await requestCaptureStream(role));
        if (epoch !== generation) throw Error("启动已取消。");
      }
      await direct.start();
      if (!ready || epoch !== generation) throw Error("转录启动已取消。");
      phase = "active";
      for (const [role, stream] of streams)
        handles.set(
          role,
          startLocalAudioCapture({
            stream,
            onChunk: (data) => pcm(role, data),
            onEnded: () => {
              if (epoch === generation)
                void stop().catch((e) => report(String(e)));
            },
            onHealthChange: (h) => {
              if (h.phase === "error" || h.phase === "interrupted")
                report(h.detail);
            },
          }),
        );
    } catch (e) {
      streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      if (epoch === generation) await stop().catch(() => {});
      throw e;
    }
  }
  function releaseMark() {
    const previous = marking;
    marking = undefined;
    if (previous)
      for (const [role, frames] of previous.held)
        for (const frame of frames) pcm(role, frame);
  }
  async function command(
    value: Event,
    waitForImages?: (signal: AbortSignal) => Promise<unknown>,
  ) {
    if (value.type === "cancel" && marking?.id === value.id) releaseMark();
    if (value.type === "ask" && ["starting", "stopping"].includes(phase))
      throw Error("请等待音频就绪。");
    if (value.type === "ask" && handles.size) {
      if (marking) throw Error("正在准备上一轮问题。");
      const mark = { id: value.id, held: new Map<string, ArrayBuffer[]>() };
      marking = mark;
      try {
        await Promise.all(
          [...handles].map(async ([role, h]) => {
            await h.flush();
            if (marking === mark) mark.held.set(role, []);
          }),
        );
        if (marking !== mark) throw Error("回答已取消或连接已变化。");
        // control() freezes its boundary before its first await.
        return direct.control(value, waitForImages);
      } finally {
        if (marking === mark) releaseMark();
      }
    } else await direct.control(value, waitForImages);
  }
  window.cue = {
    connect: open,
    command,
    audio,
    request: host.request,
    sources: host.sources,
    selectSource: host.selectSource,
    openSettings: host.openSettings,
    copy: async (text: string) => navigator.clipboard.writeText(text),
    importConnection: async () => {
      await host.importConnection();
      await open();
    },
    resize: host.resize,
    focus: host.focus,
    menu: host.menu,
    screenshot: host.screenshot,
    uploadScreenshot: async (shot: Event) => ({
      ...(await host.request("/capture/images", "POST", shot)),
      image_url: shot.image_data,
    }),
  };
  (window as any).cueCapture = { audio };
  window.addEventListener("cue:answer-requested", () =>
    receive({ type: "answer_requested" }),
  );
  window.addEventListener("cue:shot-requested", () =>
    receive({ type: "shot_requested" }),
  );
  window.addEventListener("beforeunload", () => {
    stopped = true;
    remoteEpoch++;
    clearTimeout(drainTimer);
    clearTimeout(retry);
    clearInterval(heartbeat);
    endLocal();
    socket?.close();
  });
}
