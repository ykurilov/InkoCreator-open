import { useEffect, useState } from "react";
import { Button, type ButtonSize, type TextButtonVariant } from "@ykurilov/ds-react";

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Переходим на резервный способ для Safari и мобильных браузеров.
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export function CopyButton({
  text,
  label = "Копировать",
  variant = "outline",
  size = "sm",
  disabled,
  "aria-label": ariaLabel,
}: {
  text: string;
  label?: string;
  variant?: TextButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    const ok = await copyTextToClipboard(text);
    setState(ok ? "done" : "failed");
  };
  return (
    <Button type="button" variant={variant} size={size} disabled={disabled} aria-label={ariaLabel} onClick={() => void copy()}>
      {state === "done" ? "Скопировано" : state === "failed" ? "Не вышло скопировать" : label}
    </Button>
  );
}
