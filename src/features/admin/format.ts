import { displayCredits, type CreditDisplay, type Currency } from "@shared/credit-display";
import type { ChipTone } from "@ykurilov/ds-react";
import type { AdminUser, CreditOperationDto, UpdateUserBody, UserAccess } from "@shared/api/admin";
import { PASSWORD_MIN_LENGTH } from "@shared/password-rules";
import { creditRateText, parseCreditScale } from "./markup";

const numFmt = new Intl.NumberFormat("ru-RU");
const dateFmt = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
const dayFmt = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short" });
const markupFmt = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 4 });

export const formatCredits = (value: number): string => numFmt.format(value);
export const formatSignedCredits = (value: number): string => `${value > 0 ? "+" : "−"}${numFmt.format(Math.abs(value))}`;
export const formatDay = (iso: string | null): string => (iso ? dayFmt.format(new Date(iso)) : "—");
export const formatDate = (iso: string | null): string => (iso ? dateFmt.format(new Date(iso)) : "—");
export const formatMarkup = (value: number): string => `×${markupFmt.format(value)}`;

export function formatExpiringSummary(amount: number, expiresAt: string | null): string | null {
  if (amount <= 0) return null;
  if (!expiresAt) return `со сроком ${formatCredits(amount)}`;
  return `со сроком ${formatCredits(amount)} · ближайшее ${formatDay(expiresAt)}`;
}

export const accessLabels: Record<UserAccess, { label: string; tone: ChipTone }> = {
  active: { label: "Активен", tone: "success" },
  invited: { label: "Без пароля", tone: "neutral" },
  blocked: { label: "Заблокирован", tone: "danger" },
};

export function clientStatus(user: Pick<AdminUser, "access" | "accessUntil" | "hasPassword">, now: Date): { label: string; tone: ChipTone } {
  if (user.access === "blocked") return accessLabels.blocked;
  if (user.accessUntil && new Date(user.accessUntil).getTime() <= now.getTime()) return { label: "Доступ истёк", tone: "live" };
  return user.access === "invited" || !user.hasPassword ? accessLabels.invited : accessLabels.active;
}

function formatLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function dateInputValue(iso: string | null): string {
  if (!iso) return "";
  return formatLocalDateInput(new Date(iso));
}

export type AccessEnd = { date: string; time: string; exactIso?: string };

export function accessEndFields(iso: string | null): AccessEnd {
  if (!iso) return { date: "", time: "23:59" };
  const d = new Date(iso);
  return { date: dateInputValue(iso), time: d.toTimeString().slice(0, 5), exactIso: d.toISOString() };
}

export function accessEndIso({ date, time, exactIso }: AccessEnd): string | null {
  if (!date || !time) return null;
  if (exactIso) {
    const d = new Date(exactIso);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const d = new Date(`${date}T${time}:00`);
  // Не переносим молча несуществующее местное время при переходе на летнее время.
  if (formatLocalDateInput(d) !== date || d.toTimeString().slice(0, 5) !== time) return null;
  return d.toISOString();
}

export function accessAfterHours(hours: number, now = new Date()): AccessEnd {
  const end = Math.ceil(now.getTime() / 60_000) * 60_000 + hours * 3_600_000;
  return accessEndFields(new Date(end).toISOString());
}

export function accessZone(iso: string | null): string {
  const offset = -(iso ? new Date(iso) : new Date()).getTimezoneOffset();
  const minutes = Math.abs(offset);
  return `UTC${offset < 0 ? "−" : "+"}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export type DatePreset = "+7d" | "+30d" | "eom";

export function datePresetValue(preset: DatePreset, now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  if (preset === "+7d") return formatLocalDateInput(new Date(year, month, day + 7));
  if (preset === "+30d") return formatLocalDateInput(new Date(year, month, day + 30));
  return formatLocalDateInput(new Date(year, month + 1, 0));
}

export const endOfDay = (date: string): string => new Date(`${date}T23:59:59.999`).toISOString();

export function buildInviteText({
  origin,
  email,
  password,
  credits,
  display,
  accessUntil,
}: {
  origin: string;
  email: string;
  password: string;
  credits?: number | null;
  display?: CreditDisplay;
  accessUntil?: string | null;
}): string {
  const cleanOrigin = origin.trim().replace(/\/+$/, "");
  const lines = [
    `Вход: ${cleanOrigin}`,
    `Почта: ${email.trim()}`,
    `Пароль: ${password}`,
  ];
  if (typeof credits === "number" && credits > 0) {
    lines.push(display?.creditCurrency ? `Баланс: ${displayCredits(credits, display)}` : `Кредиты: ${displayCredits(credits, display)}`);
  }
  if (accessUntil) {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(accessUntil) ? endOfDay(accessUntil) : accessUntil;
    lines.push(`Доступ до: ${formatDate(iso)} (${accessZone(iso)})`);
  }
  return lines.join("\n");
}

const PASSWORD_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const GENERATED_PASSWORD_LENGTH = Math.max(12, PASSWORD_MIN_LENGTH);

export function generatePassword(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(GENERATED_PASSWORD_LENGTH)), (b) => PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]).join("");
}

export const operationLabels: Record<CreditOperationDto["kind"], string> = {
  grant: "Начисление",
  debit: "Списание админом",
  charge: "Генерация",
  refund: "Возврат",
  expire: "Сгорели кредиты со сроком",
};

const DAY_MS = 24 * 3_600_000;
export function noveltyLabel(untilIso: string, now: Date): string {
  const left = Math.ceil((new Date(untilIso).getTime() - now.getTime()) / DAY_MS);
  return left > 0 ? `Новое · ещё ${left} дн.` : "Срок вышел";
}

export type ProfileDraft = {
  name?: string;
  keySetId?: string;
  currency?: Currency | "";
  scaleInput?: string;
  mcpEnabled?: boolean;
};

type ProfileUser = Pick<AdminUser, "role" | "name" | "keySetId" | "creditCurrency" | "creditScale" | "mcpEnabled">;

export function resolveProfileDraft(user: ProfileUser, draft: ProfileDraft) {
  const name = draft.name !== undefined ? draft.name : (user.name ?? "");
  const keySetId = draft.keySetId !== undefined ? draft.keySetId : (user.keySetId ?? "");
  const currencyDirty = draft.currency !== undefined || draft.scaleInput !== undefined;
  const currency: Currency | "" = draft.currency !== undefined ? draft.currency : (user.creditCurrency ?? "");
  const scaleInput = draft.scaleInput !== undefined ? draft.scaleInput : creditRateText(user.creditScale ?? null);
  const savedScale = currency === user.creditCurrency ? (user.creditScale ?? null) : null;
  const scale = parseCreditScale(scaleInput, savedScale);
  const rateValid = !currencyDirty || !currency || (scale.ok && scale.value !== null);
  const mcpEnabled = user.role === "admin" ? true : (draft.mcpEnabled !== undefined ? draft.mcpEnabled : user.mcpEnabled);
  const changes: UpdateUserBody = {
    ...(draft.name !== undefined && name.trim() !== (user.name ?? "") && { name: name.trim() || null }),
    ...(draft.keySetId !== undefined && (keySetId || null) !== user.keySetId && { keySetId: keySetId || null }),
    ...(currencyDirty && !currency && user.creditCurrency && { creditCurrency: null, creditScale: null }),
    ...(currencyDirty && currency && scale.ok && (currency !== user.creditCurrency || scale.value !== user.creditScale)
      ? { creditCurrency: currency, creditScale: scale.value }
      : {}),
    ...(user.role !== "admin" && draft.mcpEnabled !== undefined && draft.mcpEnabled !== user.mcpEnabled && { mcpEnabled: draft.mcpEnabled }),
  };
  return { name, keySetId, currency, scaleInput, savedScale, scale, rateValid, mcpEnabled, changes, changed: Object.keys(changes).length > 0 };
}
