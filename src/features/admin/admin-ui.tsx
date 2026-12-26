import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Banner, Button, Select, TextField } from "@ykurilov/ds-react";
import type { AdminKeySet, AntidebotProfileBody } from "@shared/api/key-sets";
import { ApiRequestError } from "@/lib/api";
import { adminKeys, updateKeySet } from "./admin-api";
import { CopyButton } from "./CopyButton";
import { accessAfterHours, accessEndFields, accessEndIso, accessZone, datePresetValue, generatePassword, type AccessEnd } from "./format";
import { keySetOptionView, patchKeySetInCache } from "./mcp-status";

export type ProxyProtocol = NonNullable<AntidebotProfileBody["protocol"]>;
export type AttemptRecord = { key: string; clientId: string };
export type AttemptStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function parseIntRange(text: string, min: number, max: number): number | null {
  const value = Number(text.replace(/\s/g, ""));
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

export function tabStorage(): AttemptStorage {
  try {
    return window.sessionStorage;
  } catch {
    const items = new Map<string, string>();
    return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), removeItem: (k) => void items.delete(k) };
  }
}

export function loadStoredAttempt(storage: AttemptStorage, storageKey: string): AttemptRecord | null {
  try {
    const saved = JSON.parse(storage.getItem(storageKey) ?? "null") as Partial<AttemptRecord> | null;
    return typeof saved?.key === "string" && typeof saved.clientId === "string" ? { key: saved.key, clientId: saved.clientId } : null;
  } catch {
    return null;
  }
}

export function saveStoredAttempt(storage: AttemptStorage, storageKey: string, attempt: AttemptRecord): void {
  try { storage.setItem(storageKey, JSON.stringify(attempt)); } catch { /* noop */ }
}

export function removeStoredAttempt(storage: AttemptStorage, storageKey: string): void {
  try { storage.removeItem(storageKey); } catch { /* noop */ }
}

export function createAttemptStore<TInput>(
  storage: AttemptStorage,
  keyOf: (id: string) => string,
  idOf: (input: TInput) => string,
  makeAttempt: (previous: AttemptRecord | null, input: TInput) => AttemptRecord,
) {
  const kept = new Map<string, AttemptRecord>();
  const forget = (id: string) => {
    kept.delete(id);
    removeStoredAttempt(storage, keyOf(id));
  };
  return {
    next(input: TInput): AttemptRecord {
      const id = idOf(input);
      const attempt = makeAttempt(kept.get(id) ?? loadStoredAttempt(storage, keyOf(id)), input);
      kept.set(id, attempt);
      saveStoredAttempt(storage, keyOf(id), attempt);
      return attempt;
    },
    forget,
    failed(id: string, error: unknown): void {
      if (error instanceof ApiRequestError && error.status === 409) forget(id);
    },
  };
}

export function QueryLoadError({ title, message, loading, onRetry }: { title: string; message?: string; loading?: boolean; onRetry(): void }) {
  return (
    <Banner tone="danger" title={title}>
      {message}{" "}
      <Button variant="link" size="sm" loading={loading} onClick={onRetry}>Повторить</Button>
    </Banner>
  );
}

export function PasswordActions({ password, onGenerate }: { password: string; onGenerate(value: string): void }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" size="sm" onClick={() => onGenerate(generatePassword())}>Сгенерировать</Button>
      <CopyButton text={password} disabled={!password} aria-label="Копировать пароль" />
    </div>
  );
}

export function AccessEndFields({ label, value, onChange, disabled, clearable }: {
  label: string; value: AccessEnd; onChange(value: AccessEnd): void; disabled: boolean; clearable?: boolean;
}) {
  const iso = accessEndIso(value);
  const pickDate = (date: string) => onChange(date ? { date, time: value.time || "23:59" } : accessEndFields(null));
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-[2_1_10rem]">
          <TextField label={label} type="date" value={value.date} disabled={disabled} onChange={(e) => pickDate(e.target.value)} />
        </div>
        <div className="min-w-0 flex-[1_1_8rem]">
          <TextField label="Время окончания" type="time" value={value.time} disabled={disabled || !value.date}
            onChange={(e) => onChange({ date: value.date, time: e.target.value })}
            error={value.date && !iso ? "Укажите время" : undefined} />
        </div>
      </div>
      <p className="m-0 text-xs text-[var(--yk-muted)]">
        Местное время ({accessZone(iso)}). {clearable && !value.date ? "Без даты доступ бессрочный." : "Часы отсчитываются от текущего момента."}
      </p>
      <div className="flex flex-wrap gap-1.5">
        {[1, 3, 6].map((hours) => (
          <Button key={hours} type="button" variant="outline" size="sm" disabled={disabled}
            onClick={() => onChange(accessAfterHours(hours))}>На {hours} ч</Button>
        ))}
      </div>
      <DatePresets onPick={pickDate} showClear={clearable && !!value.date} onClear={() => pickDate("")} disabled={disabled} />
    </div>
  );
}

export function DatePresets({
  onPick,
  showClear,
  onClear,
  extra,
  disabled,
}: {
  onPick(date: string): void;
  showClear?: boolean;
  onClear?: () => void;
  extra?: { label: string; onPick(): void } | null;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onPick(datePresetValue("+7d"))}>+7 дн.</Button>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onPick(datePresetValue("+30d"))}>+30 дн.</Button>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onPick(datePresetValue("eom"))}>Конец месяца</Button>
      {extra && (
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={extra.onPick}>{extra.label}</Button>
      )}
      {showClear && onClear && (
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onClear}>Бессрочно</Button>
      )}
    </div>
  );
}

export function KeySetSelect({
  value,
  onChange,
  sets,
  allSets,
  currentKeySetId,
  hint,
  loading,
  error,
  onRetry,
}: {
  value: string;
  onChange(id: string): void;
  sets: AdminKeySet[];
  allSets?: AdminKeySet[];
  currentKeySetId?: string | null;
  hint: ReactNode;
  loading?: boolean;
  error?: { message: string } | null;
  onRetry?: () => void;
}) {
  const queryClient = useQueryClient();
  const expand = useMutation({
    mutationFn: (setId: string) => updateKeySet(setId, { elevenlabsMcpMaxUsers: 2 }),
    onSuccess: (res) => {
      patchKeySetInCache(queryClient, res.keySet);
      void queryClient.invalidateQueries({ queryKey: adminKeys.keySets });
      onChange(res.keySet.id);
    },
  });

  if (error) {
    return (
      <div className="flex flex-col gap-2">
        {onRetry ? (
          <QueryLoadError title="Наборы ключей не загрузились" message={error.message} loading={loading} onRetry={onRetry} />
        ) : (
          <ErrorBanner error={error} />
        )}
      </div>
    );
  }

  if (loading && sets.length === 0) {
    return (
      <Select label="Набор ключей" value="" disabled hint="Загружаем наборы…">
        <option value="">Загружаем наборы…</option>
      </Select>
    );
  }

  const totalSets = allSets ?? sets;
  const activeSets = sets.filter((s) => s.enabled && !s.archived);
  const allFull = activeSets.length > 0 && activeSets.every((s) => keySetOptionView(s, currentKeySetId).disabled);
  const expandableSets = activeSets.filter((s) => s.elevenlabsMcpMaxUsers === 1 && s.users >= 1 && s.id !== currentKeySetId);

  let effectiveHint: ReactNode = hint;
  if (!loading) {
    if (totalSets.length === 0) {
      effectiveHint = "Наборов пока нет";
    } else if (activeSets.length === 0 && !currentKeySetId) {
      effectiveHint = "Все наборы выключены";
    } else if (allFull) {
      effectiveHint = "Все места в наборах заняты";
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Select label="Набор ключей" value={value} onChange={(e) => onChange(e.target.value)} hint={effectiveHint}>
        <option value="">Без набора</option>
        {sets.map((set) => {
          const opt = keySetOptionView(set, currentKeySetId);
          return <option key={set.id} value={set.id} disabled={opt.disabled}>{opt.label}</option>;
        })}
      </Select>
      {expandableSets.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-3 py-2 text-xs">
          <span className="text-[var(--yk-muted)]">Есть наборы с лимитом 1 клиент — можно сразу открыть второе место:</span>
          <div className="flex flex-wrap gap-1.5">
            {expandableSets.map((set) => (
              <Button
                key={set.id}
                type="button"
                variant="outline"
                size="sm"
                loading={expand.isPending && expand.variables === set.id}
                disabled={expand.isPending}
                onClick={() => expand.mutate(set.id)}
              >
                Разрешить второго клиента в «{set.name}»
              </Button>
            ))}
          </div>
          <ErrorBanner error={expand.error} />
        </div>
      )}
    </div>
  );
}

export function ProxyFields({
  proxy, onProxy, protocol, onProtocol, disabled, error, label = "Прокси", hint, protocolLabel = "Протокол", showProtocol = true, grid = false,
}: {
  proxy: string; onProxy(v: string): void; protocol: ProxyProtocol; onProtocol(v: ProxyProtocol): void;
  disabled?: boolean; error?: string; label?: string; hint: string; protocolLabel?: string; showProtocol?: boolean; grid?: boolean;
}) {
  const [shown, setShown] = useState(false);
  const field = (
    <div className="flex flex-col gap-1">
      <TextField
        label={label}
        type={shown ? "text" : "password"}
        autoComplete="off"
        placeholder="ip:порт:логин:пароль"
        hint={hint}
        value={proxy}
        disabled={disabled}
        onChange={(e) => onProxy(e.target.value)}
        error={error}
      />
      <div>
        <Button type="button" variant="link" size="sm" disabled={disabled} onClick={() => setShown((v) => !v)}>
          {shown ? "Скрыть" : "Показать"}
        </Button>
      </div>
    </div>
  );
  const select = showProtocol && (
    <Select label={protocolLabel} value={protocol} disabled={disabled} onChange={(e) => onProtocol(e.target.value as ProxyProtocol)}>
      <option value="auto">Авто</option>
      <option value="socks5">SOCKS5</option>
      <option value="http">HTTP</option>
    </Select>
  );
  return grid ? <div className="grid grid-cols-1 gap-2.5 md:grid-cols-[1fr_160px] [&>*]:min-w-0">{field}{select}</div> : <>{field}{select}</>;
}

export function useAdminRefresh() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: adminKeys.all });
}

export function ErrorBanner({ error }: { error: { message: string } | null | undefined }) {
  return error ? <Banner tone="danger">{error.message}</Banner> : null;
}

export function StepBox({ title, badge, testId, children }: { title: string; badge?: ReactNode; testId?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 rounded border border-[var(--yk-border)] p-3" data-testid={testId}>
      {badge ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-sm font-semibold">{title}</h3>
          {badge}
        </div>
      ) : (
        <h3 className="m-0 text-sm font-semibold">{title}</h3>
      )}
      {children}
    </section>
  );
}
