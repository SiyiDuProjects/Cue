import {
  AnswerButton,
  ConnectionStatus,
  ErrorNotice,
  FollowupInput,
  RecordButton,
  ShotButton,
} from "./Controls";
import { useEffect, useRef, useState } from "react";
import { Button, Dropdown, Spinner } from "@heroui/react";
import { Check, DotsThree, X } from "@phosphor-icons/react";
import { OneExchange, shortcut, type Message } from "./Messages";
import { CAPTION_WINDOW, CaptionStrip, joinCaptions } from "./Captions";
import "./styles.css";

/**
 * The web page: the overlay's control bar, captions and answer card in a
 * browser. Each button queues one command for the desktop, which runs it as
 * its own button press; answers are read back as the server saves them.
 */
type Desktop = {
  generation: string;
  online: boolean;
  supported: boolean;
  answerControls: boolean;
  allow: boolean;
  phase: string;
  since: number;
  uploading: number;
  uploads?: string[];
  upload_error: string;
  pending: string;
  error: string;
};
type Answer = Message & { created: number; updated: number };
type Receipt = {
  id: string;
  status: string;
  detail: string;
  result: { answer?: string; image?: string };
};
type View = {
  desktop: Desktop;
  captions: {
    id: string;
    text: string;
    created: number;
    seq: number;
    first_seq: number;
  }[];
  attachments: { id: string; created: number; ready: boolean }[];
  answers: Answer[];
  commands: (Receipt | null)[];
  now: number;
};

const EFFORTS = [
  ["", "跟随网页设置"],
  ["low", "快速"],
  ["medium", "均衡"],
  ["high", "深入"],
  ["xhigh", "最深入"],
];

// Answers save every 2 seconds while generating; one that stops saving for
// 20 seconds lost its connection. Polling never writes, so the page decides.
const stalled = (a: Answer, now: number) =>
  ["preparing", "running"].includes(a.status) && a.updated < now - 20000;
const stored = (key: string) => {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};
async function api(
  method: string,
  body?: object,
  query = "",
  signal?: AbortSignal,
) {
  const r = await fetch("/api/remote" + query, {
    method,
    signal,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(value.detail || "请登录后重试。");
  return value;
}

export default function Web() {
  const [view, setView] = useState<View | null>(null),
    [answers, setAnswers] = useState(() => new Map<string, Answer>()),
    // command id → type, until its receipt settles
    [pending, setPending] = useState<Record<string, string>>({}),
    [shots, setShots] = useState<
      Record<string, { state: "pending" | "ready" | "failed"; detail?: string }>
    >({}),
    [accepted, setAccepted] = useState<{
      answer: string;
      draft: string;
    } | null>(null),
    [error, setError] = useState(""),
    [text, setText] = useState(stored("cue.draft")),
    [effort, setEffort] = useState(stored("cue.effort"));
  const after = useRef(0),
    captionSeq = useRef(0),
    waiting = useRef(pending),
    submitting = useRef<Promise<void>>(Promise.resolve()),
    refreshing = useRef(false),
    receiptOffset = useRef(0),
    drafts = useRef<Record<string, string>>({}),
    textNow = useRef(text);
  textNow.current = text;
  waiting.current = pending;

  // The desktop can reserve an answer while the screenshot is still uploading.
  // Keep the draft through a failed capture or cancellation before the server sees it.
  useEffect(() => {
    if (!accepted || !answers.has(accepted.answer)) return;
    setText((value) => (value === accepted.draft ? "" : value));
    setAccepted(null);
  }, [answers, accepted]);

  function settle(receipts: (Receipt | null)[]) {
    const done = receipts.filter(
      (r): r is Receipt =>
        !!r &&
        !!waiting.current[r.id] &&
        !["queued", "running"].includes(r.status),
    );
    if (!done.length) return;
    setPending((p) => {
      const next = { ...p };
      for (const r of done) delete next[r.id];
      return next;
    });
    for (const r of done) {
      if (waiting.current[r.id] === "shot") {
        setShots((s) =>
          !s[r.id]
            ? s
            : {
                ...s,
                [r.id]:
                  r.status === "completed" && r.result.image === r.id
                    ? { state: "ready" }
                    : {
                        state: "failed",
                        detail: r.detail || "截图保存未确认。",
                      },
              },
        );
      }
      if (
        r.status === "completed" &&
        r.result.answer &&
        drafts.current[r.id] === textNow.current
      )
        setAccepted({ answer: r.result.answer, draft: drafts.current[r.id] });
      delete drafts.current[r.id];
    }
    const failed = done.find((r) => r.status !== "completed");
    if (failed) setError(failed.detail || "电脑未完成操作。");
  }
  async function refresh() {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      // The server reads at most eight receipts per request; the rest follow.
      const pendingIDs = Object.keys(waiting.current);
      const start = receiptOffset.current % (pendingIDs.length || 1);
      const ids = pendingIDs
        .slice(start)
        .concat(pendingIDs.slice(0, start))
        .slice(0, 8);
      receiptOffset.current = start + ids.length;
      const v: View = await api(
        "GET",
        undefined,
        "?after=" +
          after.current +
          "&captions=" +
          captionSeq.current +
          (ids.length ? "&commands=" + ids.join(",") : ""),
        AbortSignal.timeout(10000),
      );
      if (v.desktop.phase !== "active") captionSeq.current = 0;
      for (const c of v.captions)
        captionSeq.current = Math.max(captionSeq.current, c.seq ?? 0);
      setView((old) => {
        if (!old || v.desktop.phase !== "active") return v;
        const since = v.now - CAPTION_WINDOW;
        if (
          !v.captions.length &&
          (!old.captions.length || old.captions[0].created >= since)
        )
          return { ...v, captions: old.captions };
        const rows = new Map(old.captions.map((c) => [c.id, c]));
        for (const c of v.captions) rows.set(c.id, c);
        return {
          ...v,
          captions: [...rows.values()]
            .filter((c) => c.created >= since && c.text.trim())
            .sort((a, b) => a.created - b.created || a.first_seq - b.first_seq),
        };
      });
      // Once the server lists the saved attachment it owns its display, also
      // after an explicit retry of a previously failed upload.
      setShots((s) =>
        Object.fromEntries(
          Object.entries(s).filter(
            ([id]) => !v.attachments.some((a: { id: string }) => a.id === id),
          ),
        ),
      );
      for (const a of v.answers)
        after.current = Math.max(after.current, a.updated);
      setAnswers((old) => {
        const since = v.now - 3600000;
        if (
          !v.answers.length &&
          Array.from(old.values()).every((a) => a.created >= since)
        )
          return old;
        const next = new Map(old);
        for (const a of v.answers) next.set(a.id, a);
        for (const [id, a] of next) if (a.created < since) next.delete(id);
        return next;
      });
      settle(v.commands);
    } finally {
      refreshing.current = false;
    }
  }
  async function send(type: string, extra: object = {}) {
    const d = view?.desktop;
    if (!d?.online) {
      setError("电脑未连接。");
      return false;
    }
    const id = crypto.randomUUID();
    if (type === "ask") {
      setAccepted(null);
      drafts.current[id] = textNow.current;
    }
    if (type === "shot")
      setShots((s) => ({ ...s, [id]: { state: "pending" } }));
    setPending((p) => ({ ...p, [id]: type }));
    waiting.current = { ...waiting.current, [id]: type };
    setError("");
    // Order desktop commands by click, even if two HTTP requests would arrive out of order.
    // Only wait for D1 to enqueue the preceding command, never for its desktop action.
    const deadline = Date.now() + 15000;
    const submitted: Promise<Receipt> = submitting.current.then(() => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error("指令已过期，请检查电脑状态。");
      return api(
        "POST",
        { id, type, generation: d.generation, ...extra },
        "",
        AbortSignal.timeout(remaining),
      );
    });
    submitting.current = submitted.then(
      () => {},
      () => {},
    );
    try {
      settle([await submitted]);
      return true;
    } catch (e) {
      if (type === "shot")
        setShots((s) => ({
          ...s,
          [id]: {
            state: "failed",
            detail: e instanceof Error ? e.message : String(e),
          },
        }));
      setPending((p) => {
        const { [id]: _, ...rest } = p;
        return rest;
      });
      delete drafts.current[id];
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  // Poll while the page is visible: faster while something is in flight.
  // Map and stable sort preserve server insertion order for same-millisecond clicks.
  const list = Array.from(answers.values()).sort(
    (a, b) => a.created - b.created,
  );
  const now = view?.now ?? Date.now(),
    messages: Message[] = list.map((a) =>
      stalled(a, now)
        ? {
            ...a,
            status: "interrupted",
            detail: a.detail || "连接中断，未自动重发。",
          }
        : a,
    );
  const target =
      view?.desktop.pending ||
      messages.find((m) => ["preparing", "running"].includes(m.status))?.id,
    generating = !!target,
    active = generating || Object.keys(pending).length > 0;
  useEffect(() => {
    let stop = false,
      timer = 0;
    const loop = async () => {
      if (stop || document.hidden) return;
      try {
        await refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      if (!stop) timer = window.setTimeout(loop, active ? 700 : 1500);
    };
    const visible = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      void loop();
    };
    void loop();
    document.addEventListener("visibilitychange", visible);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [active]);
  useEffect(() => {
    try {
      localStorage.setItem("cue.draft", text);
      localStorage.setItem("cue.effort", effort);
    } catch {}
  }, [text, effort]);

  const d = view?.desktop,
    usable = !!d?.online && d.supported && d.allow,
    audio = d?.phase ?? "idle",
    audioBusy = ["starting", "stopping"].includes(audio),
    types = Object.values(pending),
    shooting = types.includes("shot"),
    asking = types.includes("ask");
  const status = !view
    ? "正在连接…"
    : !d!.online
      ? "电脑未连接"
      : !d!.supported
        ? "电脑上的 Cue 需要更新"
        : !d!.allow
          ? "电脑上已关闭遥控"
          : "已连接";
  // The server sends the interviewer's last ten minutes while transcribing.
  const caption = joinCaptions((view?.captions ?? []).map((c) => c.text));
  const savedIDs = new Set((view?.attachments ?? []).map((a) => a.id));
  const shotSlots = new Map(
    Object.entries(shots).filter(([id]) => !savedIDs.has(id)),
  );
  for (const id of d?.uploads ?? []) {
    if (!savedIDs.has(id) && !shotSlots.has(id))
      shotSlots.set(id, {
        state: d?.upload_error ? "failed" : "pending",
        detail: d?.upload_error,
      });
  }
  async function ask(savedOnly = false) {
    if (asking || generating) return;
    await send("ask", {
      text: text.trim(),
      ...(effort ? { effort } : {}),
      ...(savedOnly ? { savedOnly: true } : {}),
    });
  }

  const answerButton = {
    generating,
    disabled: !usable || asking || audioBusy,
    onAsk: () => void ask(),
    onCancel: () => void send("cancel", { answer: target }),
  };
  return (
    <div className="overlay web">
      <header className="bar glass">
        <ConnectionStatus online={usable} status={status} />
        <RecordButton
          phase={audio}
          since={d?.since ?? 0}
          disabled={
            !usable || types.includes("start") || types.includes("stop")
          }
          onPress={() => void send(audio === "active" ? "stop" : "start")}
        />
        <ShotButton
          label="截图并同步；Cue 回答附最近 8 张"
          busy={shooting}
          count={view?.attachments.length ?? 0}
          disabled={!usable}
          onPress={() => void send("shot")}
        />
        <AnswerButton
          {...answerButton}
          tip={"回答当前问题（" + shortcut + "）"}
        />
        <span className="separator" aria-hidden="true" />
        <Dropdown>
          <Button isIconOnly size="sm" variant="ghost" aria-label="更多">
            <DotsThree weight="bold" />
          </Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu
              aria-label="更多"
              onAction={(key) => {
                const k = String(key);
                if (k === "settings") location.href = "/settings";
                else if (k === "materials")
                  location.href = "/settings#materials";
                else setEffort(k.slice(7));
              }}
            >
              <Dropdown.Section aria-label="推理深度">
                {EFFORTS.map(([value, label]) => (
                  <Dropdown.Item
                    key={value}
                    id={"effort:" + value}
                    textValue={label}
                  >
                    <span className="menu-check">
                      {effort === value && <Check />}
                    </span>
                    {label}
                  </Dropdown.Item>
                ))}
              </Dropdown.Section>
              <Dropdown.Section aria-label="设置">
                <Dropdown.Item id="settings" textValue="回答设置">
                  <span className="menu-check" />
                  回答设置
                </Dropdown.Item>
                <Dropdown.Item id="materials" textValue="个人资料">
                  <span className="menu-check" />
                  个人资料
                </Dropdown.Item>
              </Dropdown.Section>
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      </header>
      {view && !usable && (
        <div className="banner glass" role="status">
          <span>{status}</span>
        </div>
      )}
      {(error || d?.error) && (
        <ErrorNotice message={error || d!.error} dismiss={() => setError("")} />
      )}
      {audio === "active" && <CaptionStrip text={caption} />}
      {view?.attachments.length === 8 && !d?.uploading && !d?.upload_error && (
        <div className="notice glass" role="status">
          截图已同步；Cue 回答附最近 8 张
        </div>
      )}
      <section className="card glass" aria-label="回答">
        <div className="conversation exchange-view">
          <div className="column">
            <OneExchange messages={messages} />
          </div>
        </div>
        {!messages.length && (
          <p className="empty-note">点「回答」，用最近的转录和截图生成回答。</p>
        )}
        <div className="composer">
          {((view?.attachments.length ?? 0) > 0 ||
            shotSlots.size > 0 ||
            !!d?.uploading ||
            !!d?.upload_error) && (
            <div className="attachments">
              {(view?.attachments ?? []).map((a, index) => (
                <div
                  className="attachment"
                  key={a.id}
                  data-state={a.ready ? "ready" : "failed"}
                >
                  <img
                    src={"/api/remote/images/" + encodeURIComponent(a.id)}
                    alt={"截图 " + (index + 1)}
                  />
                  <span className="attachment-state">
                    {a.ready ? (
                      <>
                        <Check weight="bold" />
                        已就绪
                      </>
                    ) : (
                      "未就绪"
                    )}
                  </span>
                  <button
                    aria-label="移除附件"
                    onClick={() => void send("unselect", { image: a.id })}
                  >
                    <X weight="bold" />
                  </button>
                </div>
              ))}
              {[...shotSlots].map(([id, shot]) => (
                <div
                  className="attachment shot-status"
                  key={id}
                  data-state={shot.state}
                  role="status"
                  title={shot.detail}
                >
                  {shot.state === "ready" ? (
                    <>
                      <img
                        src={"/api/remote/images/" + encodeURIComponent(id)}
                        alt="截图"
                      />
                      <span className="attachment-state">
                        <Check weight="bold" />
                        已就绪
                      </span>
                    </>
                  ) : shot.state === "failed" ? (
                    <>
                      <span>未就绪</span>
                      <button
                        aria-label="关闭失败提示"
                        onClick={() =>
                          setShots((s) => {
                            const next = { ...s };
                            delete next[id];
                            return next;
                          })
                        }
                      >
                        <X />
                      </button>
                    </>
                  ) : (
                    <>
                      <Spinner size="sm" color="current" />
                      <span>
                        {d?.uploads?.includes(id) ? "上传中" : "截图中"}
                      </span>
                    </>
                  )}
                </div>
              ))}
              {!d?.uploads && !!d?.uploading && !shotSlots.size && (
                <div className="attachment uploading" role="status">
                  <Spinner size="sm" color="current" />
                  <span>上传中</span>
                </div>
              )}
              {!!d?.upload_error && (
                <>
                  <span className="upload-error">{d.upload_error}</span>
                  {d.answerControls && (
                    <Button
                      size="sm"
                      variant="ghost"
                      isDisabled={answerButton.disabled || generating}
                      onPress={() => void ask(true)}
                    >
                      仅用已就绪内容回答
                    </Button>
                  )}
                </>
              )}
            </div>
          )}
          <div className="composer-row">
            <FollowupInput text={text} setText={setText} ask={ask} />
            <AnswerButton {...answerButton} />
          </div>
        </div>
      </section>
    </div>
  );
}
