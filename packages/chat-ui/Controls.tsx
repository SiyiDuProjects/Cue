import { Button, Spinner } from "@heroui/react";
import { ArrowUp, Camera, Stop, Waveform, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";

export function Tip({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <span className="tip" title={label}>
      {children}
    </span>
  );
}

export function ConnectionStatus({
  online,
  status,
}: {
  online: boolean;
  status: string;
}) {
  return (
    <>
      <span
        className={"status-dot " + (online ? "online" : "")}
        title={status}
        aria-hidden="true"
      />
      <span className="connection sr-only" role="status">
        {status}
      </span>
    </>
  );
}

function RecordingClock({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const ms = Date.now() - since;
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const time =
    (hours ? hours + ":" : "") +
    pad(Math.floor(seconds / 60) % 60) +
    ":" +
    pad(seconds % 60);
  return <span className="clock">{time}</span>;
}

type Action = { disabled: boolean; onPress: () => void };

export function RecordButton({
  phase,
  since,
  remote,
  disabled,
  onPress,
}: Action & {
  phase: string;
  since: number;
  remote?: boolean;
}) {
  const active = phase === "active";
  const busy = phase === "starting" || phase === "stopping";
  return (
    <Tip label={active ? "停止转录" : "开始转录"}>
      <Button
        size="sm"
        variant="ghost"
        className="record-button"
        isDisabled={disabled || busy}
        onPress={onPress}
      >
        {busy ? (
          <>
            <Spinner size="sm" color="current" />
            {phase === "starting" ? "开启中" : "收尾中"}
          </>
        ) : active ? (
          <>
            <span className="record-dot" aria-hidden="true" />
            <RecordingClock since={since} />
            {remote && <span className="source">网页</span>}
          </>
        ) : (
          <>
            <Waveform />
            转录
          </>
        )}
      </Button>
    </Tip>
  );
}

export function ShotButton({
  label,
  busy,
  count,
  disabled,
  onPress,
}: Action & {
  label: string;
  busy: boolean;
  count: number;
}) {
  return (
    <Tip label={label}>
      <Button
        size="sm"
        variant="ghost"
        className="shot-button"
        aria-label="截图"
        isDisabled={disabled}
        onPress={onPress}
      >
        {busy ? <Spinner size="sm" color="current" /> : <Camera />}
        {count > 0 && <span className="shot-count">{count}</span>}
      </Button>
    </Tip>
  );
}

export function AnswerButton({
  generating,
  disabled,
  onAsk,
  onCancel,
  tip,
}: {
  generating: boolean;
  disabled: boolean;
  onAsk: () => void;
  onCancel: () => void;
  tip?: string;
}) {
  const label = generating ? "停止生成" : "回答";
  const button = (
    <Button
      size="sm"
      isIconOnly={!tip}
      variant={generating ? "secondary" : "primary"}
      className={tip ? "answer-button" : "send-button"}
      aria-label={tip ? undefined : label}
      isDisabled={!generating && disabled}
      onPress={generating ? onCancel : onAsk}
    >
      {generating ? <Stop weight="fill" /> : <ArrowUp weight="bold" />}
      {tip && (generating ? "停止" : "回答")}
    </Button>
  );
  return tip ? <Tip label={generating ? label : tip}>{button}</Tip> : button;
}

export function ErrorNotice({
  message,
  dismiss,
}: {
  message: string;
  dismiss: () => void;
}) {
  return (
    <div className="notice glass" role="alert">
      <span>{message}</span>
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label="关闭提示"
        onPress={dismiss}
      >
        <X />
      </Button>
    </div>
  );
}

export function FollowupInput({
  text,
  setText,
  ask,
  collapse,
}: {
  text: string;
  setText: (value: string) => void;
  ask: () => void;
  collapse?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const desktop = !!collapse;
  useEffect(() => {
    if (!desktop || !ref.current) return;
    const el = ref.current;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }, [text, desktop]);
  return (
    <textarea
      ref={ref}
      rows={1}
      aria-label="追问或补充"
      placeholder="追问或补充…"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onPointerDown={desktop ? () => void window.cue.focus?.(true) : undefined}
      onBlur={desktop ? () => void window.cue.focus?.(false) : undefined}
      onKeyDown={(e) => {
        if (collapse && e.key === "Escape") {
          collapse();
          e.currentTarget.blur();
        }
        if (
          e.key === "Enter" &&
          (e.metaKey || e.ctrlKey) &&
          !e.nativeEvent.isComposing
        ) {
          e.preventDefault();
          ask();
        }
      }}
    />
  );
}
