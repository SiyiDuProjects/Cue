import {
  Children,
  isValidElement,
  memo,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { Button, Spinner } from "@heroui/react";
import { CodeBlock } from "@heroui-pro/react/code-block";
import {
  CaretLeft,
  CaretRight,
  Check,
  Copy,
  Images,
} from "@phosphor-icons/react";

// Message rendering shared by the Windows overlay and the Mac answer card.
export type Message = {
  id: string;
  text: string;
  answer: string;
  status: string;
  detail: string;
  context?: string;
  reasoning?: string;
};
export const busy = (m: Message) => ["preparing", "running"].includes(m.status);
const isMac = /Mac/i.test(navigator.userAgent);
export const shortcut = isMac ? "⌘ ↩" : "Ctrl ↩";
export function appendAnswerDelta(
  messages: Message[],
  id: string,
  field: "answer" | "reasoning",
  delta: string,
) {
  return messages.map((m) =>
    m.id === id ? { ...m, [field]: (m[field] ?? "") + delta } : m,
  );
}
function imageCount(m: Message) {
  try {
    return JSON.parse(m.context || "{}").images?.length || 0;
  } catch {
    return 0;
  }
}

function plainText(children: ReactNode): string {
  return Children.toArray(children)
    .map((child): string => {
      if (typeof child === "string" || typeof child === "number")
        return String(child);
      return isValidElement<{ children?: ReactNode }>(child)
        ? plainText(child.props.children)
        : "";
    })
    .join("");
}

/** Copies through the native bridge; the file:// WebView has no clipboard API. */
function CopyButton({
  text,
  label,
  className,
}: {
  text: string;
  label: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      variant="ghost"
      className={className}
      onPress={() =>
        void window.cue.copy(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? <Check /> : <Copy />}
      {copied ? "已复制" : label}
    </Button>
  );
}

function Code({ children }: { children?: ReactNode }) {
  const code = Children.toArray(children)[0];
  const props = isValidElement<{ className?: string; children?: ReactNode }>(
    code,
  )
    ? code.props
    : {};
  const language = /language-([\w+-]+)/.exec(props.className || "")?.[1];
  const text = plainText(props.children).replace(/\n$/, "");
  return (
    <CodeBlock>
      <CodeBlock.Header>
        <span className="code-language">{language || "代码"}</span>
        <CopyButton text={text} label="复制" className="code-copy" />
      </CodeBlock.Header>
      <CodeBlock.Code code={text} language={language || "plaintext"} />
    </CodeBlock>
  );
}

const markdown: Components = {
  pre: ({ children }) => <Code>{children}</Code>,
  table: ({ children }) => (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  ),
  a: ({ href, children }) =>
    href && /^https?:\/\//.test(href) ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: () => null,
};

/** Streams while the model thinks; folds away once the answer starts. */
const Reasoning = memo(function Reasoning({
  text,
  visible,
}: {
  text?: string;
  visible: boolean;
}) {
  if (!text) return null;
  const body = (
    <div className="reasoning-text">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdown}>
        {text}
      </ReactMarkdown>
    </div>
  );
  if (visible) return <div className="reasoning">{body}</div>;
  return (
    <details className="reasoning">
      <summary>思路</summary>
      {body}
    </details>
  );
});

const Exchange = memo(function Exchange({ m }: { m: Message }) {
  const images = imageCount(m);
  return (
    <article className="exchange">
      <div className="user-message">
        <p>{m.text || "回答当前问题"}</p>
        {images > 0 && (
          <span className="attachment-note">
            <Images />
            {images} 张截图
          </span>
        )}
      </div>
      <div className="assistant-message">
        <Reasoning text={m.reasoning} visible={busy(m) && !m.answer} />
        {m.answer && (
          <div className="markdown">
            <ReactMarkdown
              remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[rehypeKatex]}
              components={markdown}
            >
              {m.answer}
            </ReactMarkdown>
          </div>
        )}
        {busy(m) && (
          <div className="thinking" role="status">
            <Spinner size="sm" color="current" />
            {m.answer ? "正在回答" : "正在思考…"}
          </div>
        )}
        {m.detail && <p className="detail">{m.detail}</p>}
        {m.answer && !busy(m) && (
          <div className="message-actions">
            <CopyButton text={m.answer} label="复制" className="copy" />
          </div>
        )}
      </div>
    </article>
  );
});

/**
 * The answer card on both platforms: one exchange at a time, the newest
 * unless paged back. A new question returns to the newest. `onTurn` tells
 * the scroller whether the shown exchange is the newest.
 */
export function OneExchange({
  messages,
  onTurn,
}: {
  messages: Message[];
  onTurn?: (newest: boolean) => void;
}) {
  const latest = messages[messages.length - 1]?.id;
  const [page, setPage] = useState<{ id: string; latest: string } | null>(null);
  const chosen =
    page && page.latest === latest
      ? messages.findIndex((m) => m.id === page.id)
      : -1;
  const index = chosen >= 0 ? chosen : messages.length - 1;
  if (index < 0) return null;
  const turn = (to: number) => {
    const newest = to === messages.length - 1;
    setPage(newest ? null : { id: messages[to].id, latest });
    onTurn?.(newest);
  };
  return (
    <>
      <Exchange key={messages[index].id} m={messages[index]} />
      {messages.length > 1 && (
        <nav className="pager" aria-label="切换回答">
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            aria-label="上一条"
            isDisabled={index === 0}
            onPress={() => turn(index - 1)}
          >
            <CaretLeft />
          </Button>
          <span>
            {index + 1} / {messages.length}
          </span>
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            aria-label="下一条"
            isDisabled={index === messages.length - 1}
            onPress={() => turn(index + 1)}
          >
            <CaretRight />
          </Button>
        </nav>
      )}
    </>
  );
}

/** Both desktop windows follow streamed text until the user scrolls or pages back. */
export function DesktopConversation({
  messages,
  column,
  maxHeight,
}: {
  messages: Message[];
  column?: RefObject<HTMLDivElement | null>;
  maxHeight?: number;
}) {
  const list = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  const latest = messages[messages.length - 1]?.id,
    previous = useRef(latest);
  useEffect(() => {
    if (latest !== previous.current) follow.current = true;
    previous.current = latest;
    if (list.current && follow.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [messages, latest]);
  return (
    <div
      ref={list}
      className={"conversation exchange-view" + (column ? " content-view" : "")}
      style={{ maxHeight }}
      aria-label="回答"
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70;
      }}
    >
      <div className="column" ref={column}>
        <OneExchange
          messages={messages}
          onTurn={(newest) => {
            follow.current = newest;
            if (list.current) list.current.scrollTop = 0;
          }}
        />
      </div>
    </div>
  );
}
