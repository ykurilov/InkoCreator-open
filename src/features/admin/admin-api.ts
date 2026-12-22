import type { AdminUser, CreateUserBody, DebitBody, GrantBody, GrantResponse, ListUsersResponse, OperationsPage, UpdateUserBody, UserResponse } from "@shared/api/admin";
import type {
  AdminPricing, AntidebotBrowserStartBody, AntidebotBrowserStartResponse, AntidebotBrowserStopResponse,
  AntidebotCheckProxyResponse, AntidebotMcpConnectResponse, AntidebotMcpDisconnectResponse, AntidebotMcpStatusResponse,
  AntidebotProfileBody, AntidebotProfileResponse, CreateKeySetBody, DeleteKeySetResponse, ElevenLabsOverridesBody,
  ElevenLabsPricingResponse, KeyCheckResponse, KeySetResponse, KeySetsResponse, SplitCreditsBody, SplitCreditsResponse,
  UpdateKeySetBody, UpdatePricingBody,
} from "@shared/api/key-sets";
import type { UsersFilter } from "@shared/api/admin-reports";
import type { AdminModelsDto, AdminModelsKind } from "@shared/api/model-sets";
import type { ModelKind } from "@shared/model-sets";
import { api } from "@/lib/api";

export const adminKeys = {
  all: ["admin"] as const,
  users: (filter: UsersFilter) => ["admin", "users", filter] as const,
  user: (id: string) => ["admin", "user", id] as const,
  operations: (userId: string) => ["admin", "operations", userId] as const,
  models: ["admin", "models"] as const,
  keySets: ["admin", "key-sets"] as const,
  pricing: ["admin", "pricing"] as const,
  elevenLabsPricing: ["admin", "pricing", "elevenlabs"] as const,
};

const sendJson = <T>(method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body: unknown, signal?: AbortSignal) =>
  api<T>(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });

const post = <T>(path: string, body: unknown = {}, signal?: AbortSignal) => sendJson<T>("POST", path, body, signal);

export function usersSearch(filter: UsersFilter): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value && !(key === "sort" && value === "created_desc")) params.set(key, value);
  const text = params.toString();
  return text ? `?${text}` : "";
}

export const listUsers = (filter: UsersFilter) => api<ListUsersResponse>(`/api/admin/users${usersSearch(filter)}`);
export const getUser = async (id: string): Promise<AdminUser> => (await api<UserResponse>(`/api/admin/users/${id}`)).user;
export const usersCsvUrl = (filter: UsersFilter) => `/api/admin/users.csv${usersSearch(filter)}`;
export const createUser = async (body: CreateUserBody): Promise<AdminUser> => (await post<UserResponse>("/api/admin/users", body)).user;
export const updateUser = async (userId: string, body: UpdateUserBody): Promise<AdminUser> => (await sendJson<UserResponse>("PATCH", `/api/admin/users/${userId}`, body)).user;
export const setUserPassword = async (userId: string, password: string): Promise<AdminUser> => (await post<UserResponse>(`/api/admin/users/${userId}/password`, { password })).user;
export const grantCredits = (userId: string, body: GrantBody) => post<GrantResponse>(`/api/admin/users/${userId}/grants`, body);
export const debitCredits = (userId: string, body: DebitBody) => post<GrantResponse>(`/api/admin/users/${userId}/debits`, body);
export const listOperations = (userId: string, cursor: string | undefined) =>
  api<OperationsPage>(`/api/admin/users/${userId}/operations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);

export const loadAdminModels = () => api<AdminModelsDto>("/api/admin/models");
export const saveStarter = (kind: ModelKind, models: string[], revision: number | null | undefined, signal?: AbortSignal) =>
  sendJson<AdminModelsKind>("PUT", `/api/admin/models/${kind}/starter`, { models, revision }, signal);
export const saveNovelty = (kind: ModelKind, modelId: string, on: boolean, revision: number | null | undefined, signal?: AbortSignal) =>
  sendJson<AdminModelsKind>("PUT", `/api/admin/models/${kind}/novelty`, { modelId, on, revision }, signal);

export const loadKeySets = () => api<KeySetsResponse>("/api/admin/key-sets");
export const createKeySet = (body: CreateKeySetBody) => post<KeySetResponse>("/api/admin/key-sets", body);
export const updateKeySet = (id: string, body: UpdateKeySetBody) => sendJson<KeySetResponse>("PATCH", `/api/admin/key-sets/${id}`, body);
export const checkKeySet = (id: string) => post<KeyCheckResponse>(`/api/admin/key-sets/${id}/check`);
export const deleteKeySet = (id: string) => api<DeleteKeySetResponse>(`/api/admin/key-sets/${id}`, { method: "DELETE" });

export const createAntidebotProfile = (id: string, body: AntidebotProfileBody) => post<AntidebotProfileResponse>(`/api/admin/key-sets/${id}/antidebot/profile`, body);
export const checkAntidebotProxy = (id: string) => post<AntidebotCheckProxyResponse>(`/api/admin/key-sets/${id}/antidebot/check-proxy`);
export const startAntidebotBrowser = (id: string, body: AntidebotBrowserStartBody = {}) => post<AntidebotBrowserStartResponse>(`/api/admin/key-sets/${id}/antidebot/browser/start`, body);
export const stopAntidebotBrowser = (id: string) => post<AntidebotBrowserStopResponse>(`/api/admin/key-sets/${id}/antidebot/browser/stop`);
export const connectAntidebotMcp = (id: string) => post<AntidebotMcpConnectResponse>(`/api/admin/key-sets/${id}/antidebot/mcp/connect`);
export const getAntidebotMcpStatus = (id: string, options?: { signal?: AbortSignal }) =>
  api<AntidebotMcpStatusResponse>(`/api/admin/key-sets/${id}/antidebot/mcp/status`, { signal: options?.signal });
export const finalizeAntidebotMcp = (id: string, body: { force?: boolean } = {}, options?: { signal?: AbortSignal }) =>
  post<AntidebotMcpStatusResponse>(`/api/admin/key-sets/${id}/antidebot/mcp/finalize`, body, options?.signal);
export const disconnectAntidebotMcp = (id: string) => post<AntidebotMcpDisconnectResponse>(`/api/admin/key-sets/${id}/antidebot/mcp/disconnect`);
export const splitKeySetCredits = (id: string, body: SplitCreditsBody & { expectedUserIds?: string[] }) => post<SplitCreditsResponse>(`/api/admin/key-sets/${id}/split-credits`, body);

export const loadPricing = () => api<AdminPricing>("/api/admin/pricing");
export const savePricing = (body: UpdatePricingBody) => sendJson<AdminPricing>("PATCH", "/api/admin/pricing", body);
export const loadElevenLabsPricing = () => api<ElevenLabsPricingResponse>("/api/admin/pricing/elevenlabs");
export const saveElevenLabsOverrides = (body: ElevenLabsOverridesBody) => sendJson<ElevenLabsPricingResponse>("PUT", "/api/admin/pricing/elevenlabs", body);
