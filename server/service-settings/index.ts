// Настройки сервиса из БД (общая наценка, правки цен ElevenLabs) с коротким кэшем и межпроцессным сбросом.
import { eq } from "drizzle-orm";
import { ELEVENLABS_PRICES, withElevenLabsOverrides, type ElevenLabsPriceOverrides, type ElevenLabsPriceTable } from "@shared/elevenlabs-prices";
import { withTransaction, type Db, type Tx } from "../db/client.ts";
import type { Notifier } from "../db/notify.ts";
import { serviceSettings as settingsTable } from "../db/schema.ts";
import { logWarning } from "../error-log/index.ts";
import { APP_EVENTS_CHANNEL } from "../events/bus.ts";

export const DEFAULT_PRICE_MARKUP = 1;
export const DEFAULT_LEGACY_USD_PER_1000_CREDITS = 0.1;
export const SERVICE_SETTINGS_CHANNEL = "inko_service_settings";
const SETTINGS_ID = "global";
const CACHE_MS = 5_000;

export type ServiceSettings = {
  priceMarkup: number;
  elevenlabsOverrides: ElevenLabsPriceOverrides;
  elevenlabsPrices: ElevenLabsPriceTable;
};
export type ServiceSettingsPatch = Partial<{ priceMarkup: number; elevenlabsOverrides: ElevenLabsPriceOverrides }>;

const cache = new WeakMap<Db, { value: ServiceSettings; until: number }>();
const versions = new WeakMap<Db, number>();
const notifiers = new WeakMap<Db, Notifier>();
const versionOf = (db: Db) => versions.get(db) ?? 0;

export function toServiceSettings(row: typeof settingsTable.$inferSelect | undefined): ServiceSettings {
  const overrides = (row?.elevenlabsPrices ?? {}) as ElevenLabsPriceOverrides;
  return {
    priceMarkup: row?.priceMarkup ?? DEFAULT_PRICE_MARKUP,
    elevenlabsOverrides: overrides,
    elevenlabsPrices: withElevenLabsOverrides(ELEVENLABS_PRICES, overrides),
  };
}

export function invalidateServiceSettingsCache(db: Db): void {
  versions.set(db, versionOf(db) + 1);
  cache.delete(db);
}

export async function ensureServiceSettingsRow(db: Db | Tx): Promise<void> {
  await db
    .insert(settingsTable)
    .values({
      id: SETTINGS_ID,
      usdPer1000Credits: DEFAULT_LEGACY_USD_PER_1000_CREDITS,
      priceMarkup: DEFAULT_PRICE_MARKUP,
      elevenlabsPrices: {},
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
}

export function bindServiceSettingsNotifier(db: Db, signals: Notifier): () => void {
  notifiers.set(db, signals);
  void ensureServiceSettingsRow(db).catch((error) => {
    logWarning("service_settings.ensure_row_failed", error instanceof Error ? error.message : String(error), {
      module: "service-settings",
    });
  });
  const stopSettings = signals.listen(SERVICE_SETTINGS_CHANNEL, () => invalidateServiceSettingsCache(db));
  const stopCatalog = signals.listen(APP_EVENTS_CHANNEL, (payload) => {
    if (payload.includes('"type":"catalog"')) invalidateServiceSettingsCache(db);
  });
  const stopReconnect = signals.onReconnect(() => invalidateServiceSettingsCache(db));
  return () => {
    stopSettings();
    stopCatalog();
    stopReconnect();
    if (notifiers.get(db) === signals) notifiers.delete(db);
  };
}

export async function loadServiceSettings(db: Db): Promise<ServiceSettings> {
  const cached = cache.get(db);
  if (cached && cached.until > Date.now()) return cached.value;
  const startedVersion = versionOf(db);
  const [row] = await db.select().from(settingsTable).where(eq(settingsTable.id, SETTINGS_ID));
  const value = toServiceSettings(row);
  if (versionOf(db) === startedVersion) cache.set(db, { value, until: Date.now() + CACHE_MS });
  return value;
}

export async function updateServiceSettings(db: Db, patch: ServiceSettingsPatch): Promise<ServiceSettings> {
  const updated = await withTransaction(db, async (tx) => {
    await ensureServiceSettingsRow(tx);
    await tx.select({ id: settingsTable.id }).from(settingsTable).where(eq(settingsTable.id, SETTINGS_ID)).for("update");
    const [row] = await tx
      .update(settingsTable)
      .set({
        ...(patch.priceMarkup !== undefined ? { priceMarkup: patch.priceMarkup } : {}),
        ...(patch.elevenlabsOverrides !== undefined ? { elevenlabsPrices: patch.elevenlabsOverrides as Record<string, unknown> } : {}),
        updatedAt: new Date(),
      })
      .where(eq(settingsTable.id, SETTINGS_ID))
      .returning();
    return toServiceSettings(row);
  });
  invalidateServiceSettingsCache(db);
  notifiers.get(db)?.notify(SERVICE_SETTINGS_CHANNEL, "updated");
  return updated;
}
