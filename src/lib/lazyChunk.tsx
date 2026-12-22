import { use, useReducer, useState, type ComponentProps, type ComponentType } from "react";
import { Button } from "@ykurilov/ds-react";
import { chunkLoader } from "./chunkLoader";

function ChunkFailedNotice({ compact, onRetry, onClose }: { compact: boolean; onRetry: () => void; onClose?: () => void }) {
  const place = compact
    ? "fixed inset-x-4 bottom-6 z-[1000] mx-auto max-w-md rounded-[var(--yk-radius-lg)] border border-[var(--yk-border)] bg-[var(--yk-surface)] text-[var(--yk-text)] shadow-lg"
    : "min-h-[40vh]";
  return (
    <div role="status" className={`flex flex-col items-center justify-center gap-3 p-6 text-center text-sm ${place}`}>
      <p>Не получилось загрузить{compact ? "." : " раздел."} Возможно, вышла новая версия студии — обновите страницу, промпт и черновики сохранятся.</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="secondary" onClick={onRetry}>Повторить</Button>
        <Button variant="secondary" onClick={() => window.location.reload()}>Обновить страницу</Button>
        {onClose && <Button variant="secondary" onClick={onClose}>Закрыть</Button>}
      </div>
    </div>
  );
}

export function lazyChunk<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  fallback: "section" | "compact" | "nothing" = "section",
): ComponentType<ComponentProps<T>> & { preload(): Promise<void> } {
  const chunk = chunkLoader(load);
  function Chunk(props: ComponentProps<T>) {
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    useState(chunk.opened);
    let read = chunk.read();
    if ("pending" in read) {
      use(read.pending);
      read = chunk.read();
    }
    if ("component" in read) {
      const Component = read.component as ComponentType<ComponentProps<T>>;
      return <Component {...props} />;
    }
    if (fallback === "nothing") return null;
    const onClose = typeof (props as { onClose?: unknown }).onClose === "function" ? (props as { onClose: () => void }).onClose : undefined;
    return <ChunkFailedNotice compact={fallback === "compact"} onClose={onClose} onRetry={() => { chunk.retry(); rerender(); }} />;
  }
  Chunk.preload = chunk.preload;
  return Chunk;
}
