import type { QueryClient } from "@tanstack/react-query";
import type { AdminModelsDto, AdminModelsKind } from "@shared/api/model-sets";
import type { ModelKind } from "@shared/model-sets";
import { ApiRequestError } from "@/lib/api";
import { withDeadline } from "@/lib/deadline";
import { adminKeys } from "./admin-api";

type Revision = number | null | undefined;
export type MarksApi = {
  starter: (kind: ModelKind, ids: string[], revision: Revision, signal: AbortSignal) => Promise<AdminModelsKind>;
  novelty: (kind: ModelKind, modelId: string, on: boolean, revision: Revision, signal: AbortSignal) => Promise<AdminModelsKind>;
};
export type MarkSaves = ReturnType<typeof createMarkSaves>;
export const MARK_SAVE_TIMEOUT_MS = 30_000;

export class MarksOutdatedError extends Error {
  constructor(readonly alreadyShown: boolean) {
    super("Отметки уже изменились. Экран обновляется — повторите правку");
  }
}

type Wanted = { ids: string[]; onFail: (error: unknown) => void; basis: Revision; madeAt: number };
const older = (next: AdminModelsKind, shown: AdminModelsKind) =>
  next.revision !== undefined && shown.revision != null && (next.revision === null || next.revision < shown.revision);
const isConflict = (error: unknown) => error instanceof ApiRequestError && error.status === 409;

export function createMarkSaves(client: QueryClient, api: MarksApi) {
  const wanted: Record<ModelKind, Wanted | null> = { image: null, video: null };
  const starterQueued: Record<ModelKind, boolean> = { image: false, video: false };
  const jobs: Array<() => Promise<void>> = [];
  let running = false;
  const answered: Record<ModelKind, Map<Revision, Revision>> = { image: new Map(), video: new Map() };
  const rejected: Record<ModelKind, Map<Revision, number>> = { image: new Map(), video: new Map() };
  let step = 0;

  const shownKind = (kind: ModelKind) => client.getQueryData<AdminModelsDto>(adminKeys.models)?.[kind];
  const showStarter = (kind: ModelKind, starter: string[]) =>
    client.setQueryData<AdminModelsDto>(adminKeys.models, (dto) => dto && { ...dto, [kind]: { ...dto[kind], starter } });
  const showAnswer = (kind: ModelKind, answer: AdminModelsKind) =>
    client.setQueryData<AdminModelsDto>(adminKeys.models, (dto) =>
      !dto || older(answer, dto[kind]) ? dto : { ...dto, [kind]: { ...answer, starter: wanted[kind] ? dto[kind].starter : answer.starter } },
    );

  const revisionFor = (kind: ModelKind, basis: Revision): Revision => {
    let revision = basis;
    const passed = new Set<Revision>();
    while (answered[kind].has(revision) && !passed.has(revision)) {
      passed.add(revision);
      revision = answered[kind].get(revision);
    }
    return revision;
  };

  const write = async (kind: ModelKind, basis: Revision, madeAt: number, send: (revision: Revision, signal: AbortSignal) => Promise<AdminModelsKind>) => {
    const revision = revisionFor(kind, basis);
    const rejectedAt = revision === undefined ? undefined : rejected[kind].get(revision);
    if (rejectedAt !== undefined) throw new MarksOutdatedError(madeAt < rejectedAt);
    try {
      const answer = await withDeadline((signal) => send(revision, signal), { timeoutMs: MARK_SAVE_TIMEOUT_MS, timedOut: () => new Error("timeout") });
      if (revision !== undefined && typeof answer.revision === "number" && answer.revision !== revision) answered[kind].set(revision, answer.revision);
      return answer;
    } catch (error) {
      if (isConflict(error) && revision !== undefined) rejected[kind].set(revision, ++step);
      throw error;
    }
  };

  const enqueue = (job: () => Promise<void>) => {
    jobs.push(job);
    if (running) return;
    running = true;
    void (async () => {
      while (jobs.length) await jobs.shift()!().catch((error: unknown) => console.error(error));
      running = false;
    })();
  };

  const sendStarter = async (kind: ModelKind) => {
    starterQueued[kind] = false;
    const sent = wanted[kind];
    if (!sent) return;
    try {
      const answer = await write(kind, sent.basis, sent.madeAt, (rev, sig) => api.starter(kind, sent.ids, rev, sig));
      if (wanted[kind] === sent) wanted[kind] = null;
      showAnswer(kind, answer);
    } catch (error) {
      const latest = wanted[kind];
      if (latest !== sent && !isConflict(error)) return;
      wanted[kind] = null;
      latest?.onFail(error);
    }
  };

  return {
    save(kind: ModelKind, ids: string[], onFail: (error: unknown) => void): void {
      const unsaved = wanted[kind];
      wanted[kind] = { ids, onFail, basis: unsaved ? unsaved.basis : shownKind(kind)?.revision, madeAt: ++step };
      showStarter(kind, ids);
      if (starterQueued[kind]) return;
      starterQueued[kind] = true;
      enqueue(() => sendStarter(kind));
    },
    pending: (kind: ModelKind): string[] | null => wanted[kind]?.ids ?? null,
    novelty(kind: ModelKind, modelId: string, on: boolean): Promise<AdminModelsKind> {
      const basis = shownKind(kind)?.revision;
      const madeAt = ++step;
      return new Promise((resolve, reject) =>
        enqueue(() => write(kind, basis, madeAt, (rev, sig) => api.novelty(kind, modelId, on, rev, sig)).then((ans) => { showAnswer(kind, ans); resolve(ans); }, reject)),
      );
    },
    fresher(loaded: AdminModelsDto): AdminModelsDto {
      const shown = client.getQueryData<AdminModelsDto>(adminKeys.models);
      if (!shown) return loaded;
      const catalog = loaded.catalog ?? shown.catalog;
      return {
        image: older(loaded.image, shown.image) ? shown.image : loaded.image,
        video: older(loaded.video, shown.video) ? shown.video : loaded.video,
        ...(catalog ? { catalog } : {}),
      };
    },
  };
}

const sharedSaves = new WeakMap<QueryClient, MarkSaves>();
export function markSavesFor(client: QueryClient, api: MarksApi): MarkSaves {
  let saves = sharedSaves.get(client);
  if (!saves) { saves = createMarkSaves(client, api); sharedSaves.set(client, saves); }
  return saves;
}
