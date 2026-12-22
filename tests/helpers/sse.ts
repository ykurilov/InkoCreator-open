// Чтение потока SSE в тестах: и из app.request, и из настоящего fetch.

export type SseMessage = { id?: string; event?: string; data?: string; comment?: string };

/** Читает поток SSE из ответа по одному сообщению. */
export function sseReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue: SseMessage[] = [];

  function parse(block: string): SseMessage {
    const message: SseMessage = {};
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) message.comment = line.slice(1).trim();
      else {
        const [field, ...rest] = line.split(":");
        const value = rest.join(":").replace(/^ /, "");
        if (field === "id" || field === "event" || field === "data") message[field] = value;
      }
    }
    return message;
  }

  async function next(timeoutMs = 2000): Promise<SseMessage> {
    const deadline = Date.now() + timeoutMs;
    while (queue.length === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("нет события");
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => globalThis.setTimeout(() => resolve("timeout"), remaining)),
      ]);
      if (chunk === "timeout") throw new Error("нет события");
      if (chunk.done) throw new Error("поток закрыт");
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        queue.push(parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 2);
      }
    }
    return queue.shift()!;
  }

  /** Следующее событие, пропуская пинги. */
  async function nextEvent(timeoutMs?: number) {
    for (;;) {
      const message = await next(timeoutMs);
      if (message.event) return { ...message, json: JSON.parse(message.data ?? "null") };
    }
  }

  return { next, nextEvent, close: () => reader.cancel() };
}
