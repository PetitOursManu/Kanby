"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Bold, Italic, Underline } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n/client";
import { fromEditorDom, parseLine, toEditorHtml, type Run } from "@/lib/rich-text";

function RunNode({ run }: { run: Run }) {
  let node: React.ReactNode = run.text;
  if (run.i) node = <em className="italic">{node}</em>;
  if (run.b) node = <strong className="font-semibold">{node}</strong>;
  if (run.u) node = <u className="underline underline-offset-2">{node}</u>;
  return <>{node}</>;
}

/** One line of text with **bold**, *italic* and __underline__ shown as such. */
export function FormattedInline({ text }: { text: string }) {
  return (
    <>
      {parseLine(text).map((r, i) => (
        <RunNode key={i} run={r} />
      ))}
    </>
  );
}

/** Formatted text, line breaks kept. */
export function FormattedText({ text, className }: { text: string; className?: string }) {
  const lines = text.split("\n");
  return (
    <div className={cn("whitespace-pre-wrap break-words", className)}>
      {lines.map((line, i) => (
        <Fragment key={i}>
          <FormattedInline text={line} />
          {i < lines.length - 1 && "\n"}
        </Fragment>
      ))}
    </div>
  );
}

type Command = "bold" | "italic" | "underline";
const COMMANDS: { cmd: Command; key: string; Icon: typeof Bold }[] = [
  { cmd: "bold", key: "b", Icon: Bold },
  { cmd: "italic", key: "i", Icon: Italic },
  { cmd: "underline", key: "u", Icon: Underline },
];

/**
 * A text field with a small toolbar (bold, italic, underline; Ctrl+B / I / U).
 * What you see is what you get; the value is plain text with markers
 * (see lib/rich-text.ts), so the API, the AI agent and MCP keep working with text.
 */
export function RichTextEditor({
  value,
  onChange,
  onBlur,
  onKeyDown,
  placeholder,
  ariaLabel,
  className,
  autoFocus,
}: {
  value: string;
  onChange: (text: string) => void;
  onBlur?: () => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  placeholder?: string;
  ariaLabel: string;
  /** Classes of the editable area (height, etc.). */
  className?: string;
  autoFocus?: boolean;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  // The value this editor last showed or produced: the DOM is only rewritten when the value changes from outside.
  const shown = useRef<string | null>(null);
  const [active, setActive] = useState<Record<Command, boolean>>({ bold: false, italic: false, underline: false });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || value === shown.current) return;
    el.innerHTML = toEditorHtml(value);
    shown.current = value;
  }, [value]);

  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  const emit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const text = fromEditorDom(el);
    shown.current = text;
    onChange(text);
  }, [onChange]);

  const refreshActive = useCallback(() => {
    const el = ref.current;
    if (!el || !el.contains(document.getSelection()?.anchorNode ?? null)) return;
    try {
      setActive({
        bold: document.queryCommandState("bold"),
        italic: document.queryCommandState("italic"),
        underline: document.queryCommandState("underline"),
      });
    } catch {
      /* not supported */
    }
  }, []);

  useEffect(() => {
    document.addEventListener("selectionchange", refreshActive);
    return () => document.removeEventListener("selectionchange", refreshActive);
  }, [refreshActive]);

  function apply(cmd: Command) {
    const el = ref.current;
    if (!el) return;
    if (document.activeElement !== el) el.focus();
    try {
      document.execCommand("styleWithCSS", false, "false");
    } catch {
      /* older browsers */
    }
    document.execCommand(cmd);
    emit();
    refreshActive();
  }

  const empty = !value;

  return (
    <div className="rounded-lg border border-line-strong bg-surface transition-[border-color,box-shadow] focus-within:border-accent focus-within:shadow-[0_0_0_3px_rgb(var(--accent)/0.15)]">
      <div className="flex items-center gap-0.5 border-b border-line px-1.5 py-1" role="toolbar" aria-label={t("format.toolbar")}>
        {COMMANDS.map(({ cmd, key, Icon }) => (
          <button
            key={cmd}
            type="button"
            // Keep the selection in the text while clicking.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => apply(cmd)}
            aria-pressed={active[cmd]}
            aria-label={t(`format.${cmd}`)}
            title={`${t(`format.${cmd}`)} (Ctrl+${key.toUpperCase()})`}
            className={cn(
              "flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg",
              active[cmd] && "bg-accent-soft text-accent-fg hover:bg-accent-soft",
            )}
          >
            <Icon size={15} strokeWidth={cmd === "bold" ? 2.6 : 2} />
          </button>
        ))}
      </div>
      <div className="relative">
        {empty && placeholder && (
          <span aria-hidden="true" className="pointer-events-none absolute left-3 top-2 select-none text-sm text-faint">
            {placeholder}
          </span>
        )}
        <div
          ref={ref}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-placeholder={placeholder}
          contentEditable
          suppressContentEditableWarning
          spellCheck
          tabIndex={0}
          onInput={emit}
          onBlur={() => onBlur?.()}
          onFocus={() => {
            try {
              document.execCommand("defaultParagraphSeparator", false, "div");
            } catch {
              /* older browsers */
            }
          }}
          onKeyDown={(e) => {
            const mod = e.ctrlKey || e.metaKey;
            const k = e.key.toLowerCase();
            if (mod && !e.altKey && !e.shiftKey && (k === "b" || k === "i" || k === "u")) {
              e.preventDefault();
              apply(k === "b" ? "bold" : k === "i" ? "italic" : "underline");
              return;
            }
            onKeyDown?.(e);
          }}
          onPaste={(e) => {
            // Only plain text comes in: no foreign styles, images or links.
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain");
            if (text) document.execCommand("insertText", false, text.replace(/\r\n?/g, "\n"));
          }}
          onDrop={(e) => e.preventDefault()}
          className={cn("min-h-[2.5rem] overflow-y-auto whitespace-pre-wrap break-words px-3 py-2 text-sm leading-relaxed text-fg outline-none", className)}
        />
      </div>
    </div>
  );
}
