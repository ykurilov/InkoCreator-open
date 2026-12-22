import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Banner, Button, Chip, Dialog, SegmentedControl, TextField } from "@ykurilov/ds-react";
import type { AdminKeySet, SplitCreditsResponse } from "@shared/api/key-sets";
import { studioCreditsOf } from "@shared/price-calc";
import { ApiRequestError } from "@/lib/api";
import { adminKeys, splitKeySetCredits } from "./admin-api";
import { parseIntRange, tabStorage } from "./admin-ui";
import { endOfDay, formatCredits, formatMarkup } from "./format";
import {
  dateInputAfterDays, dateInputEndOfMonth, patchKeySetInCache, sameUserIdOrder, splitCreditsPair,
} from "./mcp-status";
import { usePricing } from "./queries";
import { splitAttempts } from "./split-attempt";

const MIN_SPLIT_CREDITS = 2;
const MAX_SPLIT_CREDITS = 2_000_000;
const MAX_EL_INPUT_CREDITS = 200_000_000;
const CONFLICT_FALLBACK_MESSAGE =
  "Состав привязанных клиентов изменился или операция устарела. Список обновлён — проверьте получателей и попробуйте ещё раз.";

type InputUnit = "studio" | "elevenlabs";

const unitOptions: { value: InputUnit; label: string }[] = [
  { value: "studio", label: "В кредитах студии" },
  { value: "elevenlabs", label: "В кредитах ElevenLabs" },
];

export function SplitCreditsDialog({ keySet, onClose, onCompleted }: { keySet: AdminKeySet; onClose(): void; onCompleted(response: SplitCreditsResponse): void }) {
  const queryClient = useQueryClient();
  const pricingQuery = usePricing();
  const [unit, setUnit] = useState<InputUnit>("studio");
  const [totalText, setTotalText] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [reason, setReason] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [attempts] = useState(() => splitAttempts(tabStorage()));
  const [acceptedPairIds, setAcceptedPairIds] = useState<string[]>(() => keySet.boundUsers.map((u) => u.id));

  const members = keySet.boundUsers;
  const currentPairIds = members.map((u) => u.id);
  const pairChanged = !sameUserIdOrder(acceptedPairIds, currentPairIds);

  const globalMarkup = pricingQuery.data?.priceMarkup ?? null;
  const parsedElCredits = unit === "elevenlabs" ? parseIntRange(totalText, 1, MAX_EL_INPUT_CREDITS) : null;
  const convertedStudioCredits =
    unit === "elevenlabs" && parsedElCredits !== null && globalMarkup !== null
      ? studioCreditsOf(parsedElCredits, globalMarkup)
      : null;

  const totalCredits =
    unit === "studio"
      ? parseIntRange(totalText, MIN_SPLIT_CREDITS, MAX_SPLIT_CREDITS)
      : convertedStudioCredits !== null && convertedStudioCredits >= MIN_SPLIT_CREDITS && convertedStudioCredits <= MAX_SPLIT_CREDITS
        ? convertedStudioCredits
        : null;

  const previewAmounts = totalCredits !== null ? splitCreditsPair(totalCredits) : null;
  const isOddSplit = totalCredits !== null && totalCredits % 2 === 1;

  const nowMs = Date.now();
  const cautionNotes: string[] = [];
  if (!keySet.enabled) cautionNotes.push("набор сейчас выключен");
  for (const member of members) {
    if (member.access === "blocked") cautionNotes.push(`клиент ${member.email} заблокирован`);
    else if (member.accessUntil && new Date(member.accessUntil).getTime() <= nowMs) cautionNotes.push(`у ${member.email} истёк доступ`);
  }

  const submitMutation = useMutation({
    mutationFn: (payload: { totalCredits: number; expiresAt: string | null; reason: string | null; clientId: string; expectedUserIds: [string, string] }) =>
      splitKeySetCredits(keySet.id, payload),
    onSuccess: (response) => {
      attempts.forget(keySet.id);
      patchKeySetInCache(queryClient, response.keySet);
      void queryClient.invalidateQueries({ queryKey: adminKeys.all });
      onCompleted(response);
      onClose();
    },
    onError: (error) => {
      attempts.failed(keySet.id, error);
      if (error instanceof ApiRequestError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: adminKeys.keySets });
        void queryClient.invalidateQueries({ queryKey: adminKeys.all });
      }
    },
  });

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (submitMutation.isPending) return;
    setShowErrors(true);
    if (pairChanged || totalCredits === null || members.length !== 2) return;
    const expiresAt = expiryDate ? endOfDay(expiryDate) : null;
    const trimmedReason = reason.trim() || null;
    const expectedUserIds: [string, string] = [members[0]!.id, members[1]!.id];
    const attempt = attempts.next({ keySetId: keySet.id, totalCredits, expiresAt, reason: trimmedReason, expectedUserIds });
    submitMutation.mutate({ totalCredits, expiresAt, reason: trimmedReason, clientId: attempt.clientId, expectedUserIds });
  };

  const amountError = (() => {
    if (!showErrors || totalCredits !== null) return undefined;
    if (unit === "elevenlabs") {
      if (globalMarkup === null) return "Не удалось загрузить общую наценку для пересчёта";
      if (parsedElCredits === null) return `Введите целое число кредитов ElevenLabs от 1 до ${formatCredits(MAX_EL_INPUT_CREDITS)}`;
      return `После пересчёта должно получиться от ${formatCredits(MIN_SPLIT_CREDITS)} до ${formatCredits(MAX_SPLIT_CREDITS)} кр. студии`;
    }
    return `Целое число от ${formatCredits(MIN_SPLIT_CREDITS)} до ${formatCredits(MAX_SPLIT_CREDITS)}`;
  })();

  const submitErrorMessage =
    submitMutation.error instanceof ApiRequestError && submitMutation.error.status === 409
      ? submitMutation.error.message || CONFLICT_FALLBACK_MESSAGE
      : submitMutation.error?.message;

  const presets = [
    { label: "+7 дн.", value: dateInputAfterDays(7) },
    { label: "+30 дн.", value: dateInputAfterDays(30) },
    { label: "Конец месяца", value: dateInputEndOfMonth() },
    { label: "Бессрочно", value: "" },
  ];

  return (
    <Dialog open onClose={onClose} title="Начислить поровну" eyebrow={keySet.name} actions={
      <>
        <Button variant="outline" onClick={onClose}>Отмена</Button>
        <Button
          variant="primary"
          type="submit"
          form="split-credits-form"
          loading={submitMutation.isPending}
          disabled={members.length !== 2 || pairChanged || (unit === "elevenlabs" && globalMarkup === null)}
        >
          Начислить обоим
        </Button>
      </>
    }>
      <form id="split-credits-form" className="flex flex-col gap-3" onSubmit={handleSubmit} noValidate data-testid="split-credits-form">
        <SegmentedControl
          aria-label="В каких единицах указать сумму"
          options={unitOptions}
          value={unit}
          onValueChange={(next) => { setUnit(next === "elevenlabs" ? "elevenlabs" : "studio"); setShowErrors(false); }}
        />

        <TextField
          label={unit === "studio" ? "Сколько кредитов студии добавить на двоих" : "Сколько кредитов ElevenLabs добавить на двоих"}
          inputMode="numeric"
          placeholder={unit === "studio" ? "Например, 10000" : "Например, 100000"}
          hint="Кредиты добавляются поверх текущего баланса каждого клиента и делятся поровну (не задают потолок)"
          value={totalText}
          onChange={(e) => setTotalText(e.target.value)}
          error={amountError}
          data-autofocus
        />

        {unit === "elevenlabs" && (
          <div className="rounded border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-3 py-2 text-xs text-[var(--yk-muted)]" data-testid="split-credits-el-conversion">
            {pricingQuery.isPending ? (
              "Загружаем общую наценку…"
            ) : globalMarkup === null ? (
              "Не удалось загрузить общую наценку — переключитесь на «В кредитах студии» или попробуйте позже."
            ) : parsedElCredits !== null && convertedStudioCredits !== null ? (
              <span>
                Пересчёт: <strong className="text-[var(--yk-ink)]">{formatCredits(parsedElCredits)} кр. ElevenLabs × 0,1 × {formatMarkup(globalMarkup)} = {formatCredits(convertedStudioCredits)} кр. студии</strong>
              </span>
            ) : (
              <span>Формула: кредиты ElevenLabs × 0,1 × общая наценка ({formatMarkup(globalMarkup)})</span>
            )}
          </div>
        )}

        {pairChanged && (
          <Banner tone="danger" title="Состав клиентов набора изменился" data-testid="split-credits-pair-changed">
            <div className="flex flex-col gap-2">
              <span>Состав клиентов набора изменился — проверьте получателей и нажмите «Обновить получателей».</span>
              <div>
                <Button type="button" variant="outline" size="sm" onClick={() => setAcceptedPairIds(currentPairIds)}>
                  Обновить получателей
                </Button>
              </div>
            </div>
          </Banner>
        )}

        {previewAmounts && members.length === 2 && (
          <div className="flex flex-col gap-2 rounded border border-[var(--yk-border)] bg-[var(--yk-surface-2)] p-3 text-sm text-[var(--yk-ink)]" data-testid="split-credits-preview">
            <div className="text-xs font-semibold text-[var(--yk-muted)]">Каждый получит поверх текущего баланса:</div>
            {members.map((member, index) => {
              const amount = previewAmounts[index]!;
              const nextBalance = member.balance + amount;
              const getsExtra = isOddSplit && index === 1;
              return (
                <div key={member.id} className="flex flex-col gap-0.5 rounded border border-[var(--yk-border)] bg-[var(--yk-surface)] px-2.5 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="break-all font-medium">{member.email}</span>
                    {getsExtra && <Chip tone="neutral">+1 кр. от нечётной суммы</Chip>}
                  </div>
                  {member.name && <span className="break-words text-xs text-[var(--yk-muted)]">{member.name}</span>}
                  <div className="text-xs text-[var(--yk-muted)]">
                    было {formatCredits(member.balance)} → станет{" "}
                    <strong className="text-[var(--yk-ink)]">{formatCredits(nextBalance)} кр.</strong>{" "}
                    (+{formatCredits(amount)})
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <TextField
            label="Срок действия кредитов"
            type="date"
            hint="Необязательно: например, до конца месяца подписки. Без даты кредиты бессрочные"
            value={expiryDate}
            onChange={(e) => setExpiryDate(e.target.value)}
          />
          <div className="flex flex-wrap gap-1.5" aria-label="Быстрый выбор срока действия">
            {presets.map((preset) => (
              <Button
                key={preset.label}
                type="button"
                variant={expiryDate === preset.value ? "primary" : "outline"}
                size="sm"
                onClick={() => setExpiryDate(preset.value)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>

        <TextField
          label="Комментарий"
          maxLength={500}
          placeholder="Например, месячный лимит ElevenLabs"
          hint="Необязательно. Виден в истории операций у обоих клиентов"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />

        {cautionNotes.length > 0 && (
          <Banner tone="neutral" data-testid="split-credits-caution">
            Обратите внимание: {cautionNotes.join("; ")}. Начислить кредиты всё равно можно.
          </Banner>
        )}

        {members.length !== 2 && (
          <Banner tone="danger">
            Начисление поровну доступно, когда к набору привязано ровно 2 клиента (сейчас: {members.length}).
          </Banner>
        )}
        {submitErrorMessage && <Banner tone="danger">{submitErrorMessage}</Banner>}
      </form>
    </Dialog>
  );
}
