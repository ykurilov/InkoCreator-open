// GET /api/bootstrap — стартовый ответ студии.
import type { SessionUser } from "@shared/api/common";
import { publicCatalog } from "@shared/catalog";
import { REFERENCE_LIMITS } from "@shared/limits";
import type { ModelSetsDto } from "@shared/model-sets";
import { videoPriceVersion } from "@shared/video-pricing";
import type { PublicVideoCatalog } from "@shared/video-types";
import * as access from "../access/index.ts";
import * as credits from "../credits/index.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { logError } from "../error-log/index.ts";
import { currentEventId } from "../events/stream.ts";
import * as feed from "../feed/index.ts";
import { providerCatalog } from "../generation/provider-catalog.ts";
import { CLIENT_BLOCK_MESSAGES, clientAccessFor } from "../key-sets/client-access.ts";
import * as modelSets from "../model-sets/index.ts";
import { NotImplementedError } from "./errors.ts";
import { takeParkedStart } from "./parked-starts.ts";

const EMPTY_MODEL_SETS: ModelSetsDto = {
  image: { models: [], orderMode: "usage", removed: [] },
  video: { models: [], orderMode: "usage", removed: [] },
  usage: { image: {}, video: {} },
  novelties: [],
};

async function orStub<T>(part: () => Promise<T>, stub: T): Promise<T> {
  try { return await part(); } catch (error) {
    if (error instanceof NotImplementedError) return stub;
    throw error;
  }
}

export async function startBootstrap(deps: AppDeps, user: SessionUser) {
  const eventId = currentEventId(deps.bus, user.id);
  return async () => {
    const [wallet, firstPage, mySets, client] = await Promise.all([
      orStub(() => credits.walletOf(deps, user.id), { balance: 0, expiring: { amount: 0, expiresAt: null } }),
      orStub(() => feed.firstPage(deps, user.id), { items: [], nextCursor: null }),
      modelSets.bootstrapFor(deps, user.id).catch((error: unknown) => { logError("bootstrap.model_sets_failed", error); return EMPTY_MODEL_SETS; }),
      clientAccessFor(deps, user.id),
    ]);
    const catalog = providerCatalog(client.access);
    return {
      user, balance: wallet.balance, expiring: wallet.expiring,
      catalog: {
        ...publicCatalog(client.markup, catalog),
        creditScale: client.creditScale ?? 1,
        creditCurrency: client.creditCurrency ?? null,
        video: { priceVersion: videoPriceVersion(client.markup, catalog.video), models: catalog.video } satisfies PublicVideoCatalog,
      },
      ...(client.blocked && { generationBlocked: { code: client.blocked, message: CLIENT_BLOCK_MESSAGES[client.blocked] } }),
      feed: firstPage, modelSets: mySets, limits: REFERENCE_LIMITS, videoRetentionDays: deps.config.videoRetentionDays, eventId,
    };
  };
}

export type BootstrapBody = Awaited<ReturnType<Awaited<ReturnType<typeof startBootstrap>>>>;

export const routes: ModuleRoutes = (app, deps) => {
  app.get("/api/bootstrap", access.requireUser(deps), async (c) => {
    const parked = await takeParkedStart(c.req.query("start"), c.var.user.id);
    if (parked) return c.json(parked);
    return c.json(await (await startBootstrap(deps, c.var.user))());
  });
};
