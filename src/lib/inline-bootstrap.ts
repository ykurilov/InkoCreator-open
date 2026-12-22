import { INLINE_BOOTSTRAP_ID, PARKED_START_KEY } from "@shared/inline-bootstrap";

export async function takeInlineBootstrap(doc: Document | undefined = globalThis.document): Promise<object | { parkedStart: string } | null> {
  if (!doc) return null;
  if (doc.readyState === "loading") await new Promise<void>((resolve) => doc.addEventListener("DOMContentLoaded", () => resolve(), { once: true }));
  const node = doc.getElementById(INLINE_BOOTSTRAP_ID);
  if (!node) return null;
  node.remove();
  try {
    const value: unknown = JSON.parse(node.textContent ?? "");
    if (!value || typeof value !== "object") return null;
    const parked = (value as Record<string, unknown>)[PARKED_START_KEY];
    return parked !== undefined ? (typeof parked === "string" ? { parkedStart: parked } : null) : value;
  } catch { return null; }
}
