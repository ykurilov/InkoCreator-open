// Реестр наборов ключей ElevenLabs MCP: кэширует расшифрованные токены шлюза и адаптеры поставщика.
import { eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import type { Notifier } from "../db/notify.ts";
import { keySets } from "../db/schema.ts";
import { logError } from "../error-log/index.ts";
import { APP_EVENTS_CHANNEL } from "../events/bus.ts";
import type { ProviderAccess } from "../generation/provider-choice.ts";
import { createDbMcpCoordinator } from "../providers/elevenlabs-mcp/db-coordinator.ts";
import { createElevenLabsMcpProvider, mcpClientInfoFor, type ElevenLabsMcpOptions } from "../providers/elevenlabs-mcp/index.ts";
import { createFakeProvider } from "../providers/fake.ts";
import type { GenerationProvider, ProviderName } from "../providers/types.ts";
import { invalidateServiceSettingsCache, loadServiceSettings, type ServiceSettings } from "../service-settings/index.ts";
import { cipherOf, keySetRow, secretsOf, type KeySetRow, type KeySetSecrets } from "./repo.ts";

export const KEY_SETS_INVALIDATE_CHANNEL = "inko_key_sets_invalidate";
const CACHE_MS = 5_000;

export type KeySetStatus = { id: string; name: string; enabled: boolean; archived: boolean; broken: boolean };
export type KeySetRegistry = {
  status(id: string): Promise<KeySetStatus | null>;
  access(id: string | null): Promise<ProviderAccess>;
  load(ids: Iterable<string | null>): Promise<void>;
  adapter(name: ProviderName | "local", id: string | null): GenerationProvider | undefined;
  adapters(): GenerationProvider[];
  refreshIfStale?(id: string): Promise<void>;
  invalidate(id?: string): void;
};

type Entry = {
  row: KeySetRow | null;
  secrets: KeySetSecrets | null;
  broken: boolean;
  until: number;
  fingerprint: string;
  adapters: Partial<Record<ProviderName, GenerationProvider>>;
};

export function isMcpStatusReady(mcpLastStatus?: string | null): boolean {
  return mcpLastStatus === "connected" || mcpLastStatus === null || mcpLastStatus === undefined;
}

export function accessOf(
  secrets: KeySetSecrets,
  settings: ServiceSettings,
  fake: boolean,
  mcpLastStatus?: string | null,
): ProviderAccess {
  if (!secrets.enabled || secrets.archived) return {};
  if (fake) return { fake: true, elevenlabs: { prices: settings.elevenlabsPrices } };
  const mcpReady = Boolean(secrets.elevenlabsMcpUrl && secrets.elevenlabsMcpToken) && isMcpStatusReady(mcpLastStatus);
  return mcpReady ? { elevenlabs: { prices: settings.elevenlabsPrices } } : {};
}

export function createKeySetRegistry(deps: { config: Config; db: Db; mcpOptions?: Partial<ElevenLabsMcpOptions>; signals?: Notifier }): KeySetRegistry {
  const { config, db, signals } = deps;
  const fake = config.imageProvider === "fake", cipher = cipherOf(config);
  const entries = new Map<string, Entry>(), inFlight = new Map<string, Promise<Entry>>();
  let invalidationSeq = 0, fakeAdapter: GenerationProvider | undefined;

  function invalidateLocal(id?: string): void {
    invalidationSeq += 1;
    if (id === undefined) {
      for (const e of entries.values()) e.until = 0;
      inFlight.clear();
    } else {
      const e = entries.get(id);
      if (e) e.until = 0;
      inFlight.delete(id);
    }
  }

  if (signals) {
    signals.listen(KEY_SETS_INVALIDATE_CHANNEL, (payload) => {
      invalidateLocal(payload || undefined);
      invalidateServiceSettingsCache(db);
    });
    signals.listen(APP_EVENTS_CHANNEL, (payload) => {
      if (payload.includes('"type":"catalog"')) {
        invalidateLocal();
        invalidateServiceSettingsCache(db);
      }
    });
    signals.onReconnect(() => {
      invalidateLocal();
      invalidateServiceSettingsCache(db);
    });
  }

  const fakeProvider = () => {
    if (!fakeAdapter) {
      const { dir, delayMs } = config.fakeProvider ?? {};
      fakeAdapter = createFakeProvider({ ...(dir && { sharedDir: dir }), ...(delayMs !== undefined && { delayMs }) });
    }
    return fakeAdapter;
  };

  const adaptersFor = (secrets: KeySetSecrets): Entry["adapters"] => {
    if (fake || !secrets.elevenlabsMcpUrl || !secrets.elevenlabsMcpToken) return {};
    return {
      elevenlabs: createElevenLabsMcpProvider(
        { mcpUrl: secrets.elevenlabsMcpUrl, gatewayToken: secrets.elevenlabsMcpToken, clientInfo: mcpClientInfoFor(config.antidebot?.oauthClientId) },
        { coordinator: createDbMcpCoordinator({ db, keySetId: secrets.id }), ...deps.mcpOptions },
      ),
    };
  };

  async function loadEntry(id: string, startedSeq: number): Promise<Entry> {
    const known = entries.get(id);
    const row = (await keySetRow(db, id)) ?? null;
    let secrets: KeySetSecrets | null = null, broken = false;
    if (row) {
      try {
        secrets = secretsOf(cipher, row);
      } catch (error) {
        broken = true;
        const stamp = `broken:${row.updatedAt.getTime()}`;
        if (known?.fingerprint !== stamp) logError("key_sets.unreadable", error, { module: "key-sets", details: { keySetId: id } });
      }
    }
    const fingerprint = broken
      ? `broken:${row!.updatedAt.getTime()}`
      : secrets
        ? JSON.stringify([secrets.elevenlabsMcpUrl, secrets.elevenlabsMcpToken])
        : "";
    const currentKnown = entries.get(id) ?? known;
    const same = currentKnown !== undefined && currentKnown.fingerprint === fingerprint;
    const fresh: Entry = {
      row, secrets, broken, until: invalidationSeq === startedSeq ? Date.now() + CACHE_MS : 0, fingerprint,
      adapters: same ? currentKnown.adapters : secrets ? adaptersFor(secrets) : {},
    };
    if (invalidationSeq === startedSeq || !entries.has(id)) entries.set(id, fresh);
    return fresh;
  }

  function entry(id: string): Promise<Entry> {
    const known = entries.get(id);
    if (known && known.until > Date.now()) return Promise.resolve(known);
    const pending = inFlight.get(id);
    if (pending) return pending;
    const promise = loadEntry(id, invalidationSeq).finally(() => { if (inFlight.get(id) === promise) inFlight.delete(id); });
    inFlight.set(id, promise);
    return promise;
  }

  return {
    async status(id) {
      const { row, broken } = await entry(id);
      return row && { id: row.id, name: row.name, enabled: row.enabled, archived: row.archivedAt !== null, broken };
    },
    async access(id) {
      if (!id) return {};
      const { row, secrets } = await entry(id);
      return secrets ? accessOf(secrets, await loadServiceSettings(db), fake, row?.elevenlabsMcpLastStatus) : {};
    },
    async load(ids) {
      const settled = await Promise.allSettled([...new Set(ids)].flatMap((id) => (id ? [entry(id)] : [])));
      for (const outcome of settled) if (outcome.status === "rejected") logError("key_sets.load_failed", outcome.reason, { module: "key-sets" });
    },
    adapter(name, id) {
      if (name === "local") return undefined;
      if (fake) return name === "elevenlabs" ? fakeProvider() : undefined;
      return id ? entries.get(id)?.adapters[name] : undefined;
    },
    adapters() {
      if (fake) return fakeAdapter ? [fakeAdapter] : [];
      return [...entries.values()].flatMap((e) => Object.values(e.adapters));
    },
    async refreshIfStale(id) {
      if (fake || !id) return;
      const known = entries.get(id);
      if (!known || known.until <= Date.now()) {
        await entry(id);
        return;
      }
      const [meta] = await db.select({ updatedAt: keySets.updatedAt }).from(keySets).where(eq(keySets.id, id));
      const knownAt = known.row?.updatedAt?.getTime() ?? null;
      const freshAt = meta?.updatedAt?.getTime() ?? null;
      if (knownAt !== freshAt) {
        invalidateLocal(id);
        await entry(id);
      }
    },
    invalidate(id) {
      invalidateLocal(id);
      if (id === undefined) invalidateServiceSettingsCache(db);
      signals?.notify(KEY_SETS_INVALIDATE_CHANNEL, id ?? "");
    },
  };
}

const registries = new WeakMap<Config, WeakMap<Db, KeySetRegistry>>();

export function keySetsOf(deps: { config: Config; db: Db; keySets?: KeySetRegistry }): KeySetRegistry {
  if (deps.keySets) return deps.keySets;
  let byDb = registries.get(deps.config);
  if (!byDb) registries.set(deps.config, (byDb = new WeakMap()));
  let registry = byDb.get(deps.db);
  if (!registry) byDb.set(deps.db, (registry = createKeySetRegistry(deps)));
  return registry;
}
