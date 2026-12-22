// Повторы с паузой при временных сетевых сбоях и ограниченное чтение тела ответа.
export const PATIENCE_BUDGET_MS = 60_000;
const FIRST_PAUSE_MS = 500;
const MAX_PAUSE_MS = 2000;

export class TransientFetchError extends Error {
  readonly name = "TransientFetchError";
}

export const isTransientStatus = (status: number) => status === 404 || status === 408 || status === 429 || status >= 500;

export type PatienceOptions = { budgetMs?: number; maxPauseMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number };

export async function withPatience<T>(attempt: () => Promise<T>, options: PatienceOptions = {}): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? PATIENCE_BUDGET_MS);
  const maxPause = options.maxPauseMs ?? MAX_PAUSE_MS;
  for (let pause = Math.min(FIRST_PAUSE_MS, maxPause); ; pause = Math.min(pause * 2, maxPause)) {
    try { return await attempt(); } catch (error) {
      const left = deadline - now();
      if (!(error instanceof TransientFetchError) || left <= 0) throw error;
      await sleep(Math.min(pause, left));
    }
  }
}

export async function readBoundedBody(
  response: Response,
  maxBytes: number,
  label: string,
  formatError: (err: unknown) => string = (e) => (e instanceof Error ? e.message : String(e)),
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (declared > maxBytes) { await response.body?.cancel().catch(() => {}); throw new Error(`${label}: больше предела`); }
  const body = response.body?.getReader();
  if (!body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(`${label}: больше предела`);
    return bytes;
  }
  const read = () => body.read().catch((err: unknown) => Promise.reject(new TransientFetchError(`${label}: ${formatError(err) || "обрыв соединения"}`)));
  const encoded = Boolean(response.headers.get("content-encoding"));
  if (!encoded && Number.isInteger(declared) && declared > 0) {
    const buffer = Buffer.allocUnsafe(declared);
    let filled = 0;
    for (let part = await read(); !part.done; part = await read()) {
      if (filled + part.value.byteLength > declared) { await body.cancel().catch(() => {}); throw new Error(`${label}: длиннее заявленного`); }
      buffer.set(part.value, filled);
      filled += part.value.byteLength;
    }
    if (filled !== declared) throw new Error(`${label}: короче заявленного`);
    return buffer;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await read(); !part.done; part = await read()) {
    size += part.value.byteLength;
    if (size > maxBytes) { await body.cancel().catch(() => {}); throw new Error(`${label}: больше предела`); }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}
