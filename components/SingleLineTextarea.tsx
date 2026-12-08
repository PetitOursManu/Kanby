"use client";

import { forwardRef } from "react";
import { cn } from "@/lib/utils";

type Props = Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "rows" | "wrap" | "value" | "onChange"> & {
  value: string;
  onValueChange: (value: string) => void;
  /** Called on Enter. Without it, Enter submits the enclosing form, as in an <input>. */
  onEnter?: () => void;
};

/**
 * A one-line text field that behaves like an <input> but is a <textarea>,
 * so spell checkers that only look at textareas and contenteditable elements
 * (such as the Correcty extension) also check it.
 *  - Enter submits the form (or calls `onEnter`), never inserts a line break,
 *    and does nothing while an IME composition is in progress.
 *  - Line breaks that get in anyway (paste, drop) become spaces.
 *  - The text does not wrap: like an input, it scrolls sideways to the caret.
 */
export const SingleLineTextarea = forwardRef<HTMLTextAreaElement, Props>(function SingleLineTextarea(
  { value, onValueChange, onEnter, onKeyDown, onSelect, className, ...rest },
  ref,
) {
  return (
    <textarea
      ref={ref}
      {...rest}
      rows={1}
      wrap="off"
      value={value}
      onChange={(e) => {
        const el = e.target;
        const clean = el.value.replace(/\r\n|[\r\n]/g, " ");
        if (clean !== el.value) {
          // Same length when only "\n" is replaced, so the caret stays put.
          const { selectionStart, selectionEnd } = el;
          el.value = clean;
          el.setSelectionRange(selectionStart, selectionEnd);
        }
        onValueChange(clean);
      }}
      onSelect={(e) => {
        onSelect?.(e);
        // A textarea scrolls the caret to its padding edge; an input shows its left padding again at the start.
        if (e.currentTarget.selectionEnd === 0) e.currentTarget.scrollLeft = 0;
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || e.key !== "Enter") return;
        e.preventDefault();
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (onEnter) {
          onEnter();
          return;
        }
        // Implicit submission, as an <input> does: not when the default button is disabled.
        const form = e.currentTarget.form;
        if (!form) return;
        const button = form.querySelector<HTMLButtonElement | HTMLInputElement>(
          "button:not([type]), button[type=submit], input[type=submit]",
        );
        if (button?.disabled) return;
        form.requestSubmit(button ?? undefined);
      }}
      className={cn("resize-none overflow-hidden whitespace-pre", className)}
    />
  );
});
