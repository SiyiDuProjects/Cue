import { startTransition, useEffect, useRef, useState } from "react";
import { type Event } from "./bridge";
import {
  appendAnswerDelta,
  DesktopConversation,
  type Message,
} from "./Messages";
import "./styles.css";

/**
 * Mac answer card. The native overlay owns every control and the answer
 * list; this page shows one exchange at a time and reports its height so
 * the overlay hugs the answer. Native sends the full list on structural
 * changes and forwards answer deltas, which are applied here.
 */
export default function Content() {
  const [messages, setMessages] = useState<Message[]>([]);
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const listener = (event: globalThis.Event) => {
      const e = (event as CustomEvent).detail as Event;
      if (e.type === "render") setMessages(e.messages);
      if (e.type === "answer_delta" || e.type === "answer_reasoning") {
        const field = e.type === "answer_delta" ? "answer" : "reasoning";
        // Streamed Markdown can yield to typing, cancel and other controls.
        startTransition(() =>
          setMessages((ms) => appendAnswerDelta(ms, e.id, field, e.delta)),
        );
      }
    };
    window.addEventListener("cue:event", listener);
    // Events sent before this listener existed were dropped; ask for them.
    void window.cue.ready?.();
    return () => window.removeEventListener("cue:event", listener);
  }, []);
  useEffect(() => {
    const el = column.current!;
    const observer = new ResizeObserver(() => {
      void window.cue.height?.(
        el.childElementCount ? Math.ceil(el.getBoundingClientRect().height) : 0,
      );
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return <DesktopConversation messages={messages} column={column} />;
}
