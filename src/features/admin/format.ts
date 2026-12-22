import type { ChipTone } from "@ykurilov/ds-react";
import type { AdminUser, CreditOperationDto, UserAccess } from "@shared/api/admin";
import { PASSWORD_MIN_LENGTH } from "@shared/password-rules";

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
  accessUntil,
}: {
  origin: string;
  email: string;
  password: string;
  credits?: number | null;
  accessUntil?: string | null;
}): string {
  const cleanOrigin = origin.trim().replace(/\/+$/, "");
  const lines = [
    `Вход: ${cleanOrigin}`,
    `Почта: ${email.trim()}`,
    `Пароль: ${password}`,
  ];
  if (typeof credits === "number" && credits > 0) {
    lines.push(`Кредиты: ${formatCredits(credits)}`);
  }
  if (accessUntil) {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(accessUntil) ? endOfDay(accessUntil) : accessUntil;
    lines.push(`Доступ до: ${formatDay(iso)}`);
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
