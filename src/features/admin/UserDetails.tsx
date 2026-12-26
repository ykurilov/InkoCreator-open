import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link } from "wouter";
import { Banner, Button, Card, Chip, SegmentedControl, Skeleton, Switch, Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow, TextField, useToast } from "@ykurilov/ds-react";
import { MAX_GRANT, type AdminUser, type CreditOperationDto, type GrantResponse, type UpdateUserBody } from "@shared/api/admin";
import { displayCredits, currencySymbol, moneyCredits, type Currency } from "@shared/credit-display";
import { CurrencyFields, currencyNames, defaultCreditRate } from "./CurrencyFields";
import { PASSWORD_MIN_LENGTH } from "@shared/password-rules";
import { useSessionUser } from "@/app/session";
import { ApiRequestError } from "@/lib/api";
import { adminKeys, debitCredits, grantCredits, listOperations, setUserPassword, updateUser } from "./admin-api";
import { AccessEndFields, DatePresets, ErrorBanner, KeySetSelect, PasswordActions, QueryLoadError, parseIntRange, tabStorage } from "./admin-ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyButton } from "./CopyButton";
import { grantAttempts } from "./grant-attempt";
import {
  buildInviteText,
  clientStatus,
  accessEndFields,
  accessEndIso,
  endOfDay,
  formatCredits,
  formatDate,
  formatDay,
  formatExpiringSummary,
  formatSignedCredits,
  operationLabels,
  resolveProfileDraft,
  type AccessEnd,
  type ProfileDraft,
} from "./format";
import { creditRateText } from "./markup";
import { useKeySets } from "./queries";

export function UserDetails({ user }: { user: AdminUser }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const sessionUser = useSessionUser();
  const keySets = useKeySets();
  const [confirmingBlock, setConfirmingBlock] = useState(false);

  const isSelf = sessionUser.id === user.id;
  const blocked = user.access === "blocked";
  const status = clientStatus(user, new Date());
  const expiring = formatExpiringSummary(user.expiring.amount, user.expiring.expiresAt);
  const title = user.name ? `${user.name} · ${user.email}` : user.email;

  const syncUser = (saved: AdminUser) => {
    queryClient.setQueryData(adminKeys.user(saved.id), saved);
    void queryClient.invalidateQueries({ queryKey: ["admin", "users"] });
    void queryClient.invalidateQueries({ queryKey: adminKeys.keySets });
  };

  const refreshCredits = (nextBalance?: number) => {
    if (typeof nextBalance === "number") {
      queryClient.setQueryData<AdminUser>(adminKeys.user(user.id), (cur) => (cur ? { ...cur, balance: nextBalance } : cur));
    }
    void queryClient.invalidateQueries({ queryKey: adminKeys.user(user.id) });
    void queryClient.invalidateQueries({ queryKey: ["admin", "users"] });
    void queryClient.invalidateQueries({ queryKey: adminKeys.operations(user.id) });
    void queryClient.invalidateQueries({ queryKey: adminKeys.keySets });
  };

  const access = useMutation({
    mutationFn: (next: "active" | "blocked") => updateUser(user.id, { access: next }),
    onSuccess: (saved, next) => {
      syncUser(saved);
      setConfirmingBlock(false);
      toast.show({ message: next === "blocked" ? "Клиент заблокирован" : "Клиент разблокирован" });
    },
  });

  const currentKeySet = user.keySetId ? keySets.data?.find((s) => s.id === user.keySetId) : null;
  const keySetMeta = !user.keySetId ? (
    <span>Без набора — генерации закрыты</span>
  ) : keySets.isPending ? (
    <span>Набор MCP: …</span>
  ) : keySets.isError ? (
    <span>Набор MCP: не загрузился</span>
  ) : (
    <span>
      Набор MCP:{" "}
      <Link href={`/admin/keys?set=${user.keySetId}`} className="font-medium text-[var(--yk-accent)] no-underline hover:underline">
        {currentKeySet?.name ?? "Набор удалён"}
      </Link>
    </span>
  );

  return (
    <Card
      title={title}
      status={
        <div className="flex flex-wrap items-center gap-1.5">
          {isSelf && <Chip tone="neutral">Вы</Chip>}
          {user.role !== "admin" && user.mcpEnabled && <Chip tone="neutral">MCP</Chip>}
          <Chip tone={status.tone}>{status.label}</Chip>
        </div>
      }
      data-testid="admin-user-details"
    >
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-2 rounded-xl border border-[var(--yk-border)] bg-[var(--yk-surface-2)] p-4">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{formatCredits(user.balance)}</span>
            <span className="text-sm text-[var(--yk-muted)]">кредитов студии</span>
            {(user.creditCurrency || (user.creditScale && user.creditScale !== 1)) && <span className="text-sm">У клиента {displayCredits(user.balance, user)}{!user.creditCurrency && " кр."}</span>}
            {expiring && <span className="text-xs text-[var(--yk-muted)]">({expiring})</span>}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--yk-muted)]">
            {keySetMeta}
            <span>Последний вход: {user.lastSeenAt ? formatDay(user.lastSeenAt) : "Не заходил"}</span>
            <span>Создан: {formatDay(user.createdAt)}</span>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.15fr_0.85fr] [&>*]:min-w-0">
          <div className="flex flex-col gap-6">
            <CreditsForm
              userId={user.id}
              userEmail={user.email}
              key={`${user.id}:${user.creditCurrency}:${user.creditScale}`}
              currency={user.creditCurrency ?? null}
              creditScale={user.creditScale ?? 1}
              balance={user.balance}
              onChanged={(nextBalance) => refreshCredits(nextBalance)}
              onConflictRefresh={() => refreshCredits()}
            />
            <OperationHistory userId={user.id} />
          </div>

          <div className="flex flex-col gap-6">
            <ProfileForm user={user} onSaved={syncUser} />

            {isSelf ? (
              <p className="m-0 rounded border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-3 py-2 text-xs text-[var(--yk-muted)]">
                Это ваша учётная запись: срок доступа и блокировка для себя отключены.
              </p>
            ) : (
              <AccessUntilForm user={user} onSaved={syncUser} />
            )}

            <PasswordForm user={user} onSaved={syncUser} />

            {!isSelf && (
              <section className="flex flex-col items-start gap-2 rounded border border-[var(--yk-border)] p-3" aria-label="Опасная зона">
                <h3 className="m-0 text-sm font-semibold">Опасная зона</h3>
                <p className="m-0 text-xs text-[var(--yk-muted)]">
                  {blocked
                    ? "Клиент сейчас заблокирован и не может входить в студию."
                    : "Блокировка сразу завершит все сессии клиента и остановит его доступ к генерациям."}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  loading={access.isPending}
                  onClick={() => (blocked ? access.mutate("active") : setConfirmingBlock(true))}
                >
                  {blocked ? "Разблокировать" : "Заблокировать"}
                </Button>
                <ErrorBanner error={access.error} />
                <ConfirmDialog
                  open={confirmingBlock}
                  title="Заблокировать клиента?"
                  eyebrow="Блокировка"
                  tone="danger"
                  confirmLabel="Заблокировать"
                  loading={access.isPending}
                  onClose={() => setConfirmingBlock(false)}
                  onConfirm={() => access.mutate("blocked")}
                >
                  Клиент {user.email} сразу выйдет со всех устройств и не сможет запускать генерации (включая подключённого ИИ-агента MCP).
                </ConfirmDialog>
              </section>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}

function ProfileForm({ user, onSaved }: { user: AdminUser; onSaved(saved: AdminUser): void }) {
  const keySets = useKeySets();
  const toast = useToast();
  const [draft, setDraft] = useState<ProfileDraft>({});
  const { name, keySetId, currency, scaleInput, savedScale, rateValid, mcpEnabled, changes, changed } = resolveProfileDraft(user, draft);

  const save = useMutation({
    mutationFn: ({ body }: { body: UpdateUserBody; sent: ProfileDraft }) => updateUser(user.id, body),
    onSuccess: (saved, { sent }) => {
      setDraft((cur) => {
        const next: ProfileDraft = { ...cur };
        if (next.name === sent.name) delete next.name;
        if (next.keySetId === sent.keySetId) delete next.keySetId;
        if (next.mcpEnabled === sent.mcpEnabled) delete next.mcpEnabled;
        if (next.currency === sent.currency && next.scaleInput === sent.scaleInput) {
          delete next.currency;
          delete next.scaleInput;
        }
        return next;
      });
      onSaved(saved);
      toast.show({ message: "Изменения сохранены" });
    },
  });

  const options = (keySets.data ?? []).filter((s) => (s.enabled && !s.archived) || s.id === user.keySetId);
  const current = keySets.data?.find((s) => s.id === user.keySetId);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!changed || !rateValid || save.isPending) return;
    save.mutate({ body: changes, sent: draft });
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} data-testid="admin-client-profile" aria-label="Данные клиента">
      <h3 className="m-0 text-base font-semibold">Данные клиента</h3>
      <TextField label="Имя" hint="Необязательно" autoComplete="off" value={name} onChange={(e) => setDraft((cur) => ({ ...cur, name: e.target.value }))} />
      <KeySetSelect
        value={keySetId}
        onChange={(next) => setDraft((cur) => ({ ...cur, keySetId: next }))}
        sets={options}
        allSets={keySets.data}
        currentKeySetId={user.keySetId}
        loading={keySets.isPending}
        error={keySets.error}
        onRetry={() => void keySets.refetch()}
        hint={
          current && (!current.enabled || current.archived)
            ? current.archived
              ? "Этот набор в архиве: новые генерации у клиента закрыты. Выберите другой"
              : "Этот набор выключен: новые генерации у клиента закрыты. Включите его на вкладке «Наборы MCP» или выберите другой"
            : !keySetId
              ? "Без набора клиент не сможет запускать генерации"
              : <>Ключи поставщиков, на которых работают генерации клиента. <Link href="/admin/keys">Наборы MCP</Link></>
        }
      />
      <CurrencyFields currency={currency} rate={scaleInput} savedScale={savedScale} showErrors balance={user.balance}
        changeCurrency={(next) => {
          setDraft((cur) => ({
            ...cur,
            currency: next,
            scaleInput: next === (user.creditCurrency ?? "") ? creditRateText(user.creditScale ?? null) : defaultCreditRate(next),
          }));
        }}
        changeRate={(next) => {
          setDraft((cur) => ({
            ...cur,
            currency: cur.currency !== undefined ? cur.currency : (user.creditCurrency ?? ""),
            scaleInput: next,
          }));
        }} />
      <div className="flex flex-col gap-1">
        {user.role === "admin" ? (
          <>
            <Switch checked disabled data-testid="admin-client-mcp-switch">Доступ к ИИ-агенту (MCP)</Switch>
            <p className="m-0 text-xs text-[var(--yk-muted)]">У администраторов включён всегда</p>
          </>
        ) : (
          <>
            <Switch
              checked={mcpEnabled}
              onCheckedChange={(next) => setDraft((cur) => ({ ...cur, mcpEnabled: next }))}
              data-testid="admin-client-mcp-switch"
            >
              Доступ к ИИ-агенту (MCP)
            </Switch>
            <p className="m-0 text-xs text-[var(--yk-muted)]">
              Клиент сможет создать личный ключ в Настройках → «ИИ-агент». При выключении действующий ключ сразу отзывается.
            </p>
          </>
        )}
      </div>
      <div>
        <Button type="submit" variant="outline" size="sm" loading={save.isPending} disabled={!changed || !rateValid}>Сохранить</Button>
      </div>
      <ErrorBanner error={save.error} />
    </form>
  );
}

function AccessUntilForm({ user, onSaved }: { user: AdminUser; onSaved(saved: AdminUser): void }) {
  const toast = useToast();
  const savedEnd = accessEndFields(user.accessUntil);
  const [draftEnd, setDraftEnd] = useState<AccessEnd | null>(null);
  const end = draftEnd ?? savedEnd;
  const iso = accessEndIso(end);
  const save = useMutation({
    mutationFn: (accessUntil: string | null) => updateUser(user.id, { accessUntil }),
    onSuccess: (saved) => {
      setDraftEnd(null);
      onSaved(saved);
      toast.show({ message: saved.accessUntil ? "Срок доступа сохранён" : "Доступ сделан бессрочным" });
    },
  });
  const status = user.accessUntil ? `${new Date(user.accessUntil).getTime() <= Date.now() ? "Закончился" : "До"} ${formatDate(user.accessUntil)}` : "Бессрочно";
  const unchanged = !draftEnd || !iso || (end.exactIso ? end.exactIso === user.accessUntil : end.date === savedEnd.date && end.time === savedEnd.time);

  return (
    <form className="flex flex-col items-start gap-2.5" onSubmit={(e) => { e.preventDefault(); if (!unchanged && !save.isPending) save.mutate(iso); }} data-testid="admin-access-until">
      <h3 className="m-0 text-base font-semibold">Срок доступа: {status}</h3>
      <AccessEndFields label="До какого дня" value={end} onChange={setDraftEnd} disabled={save.isPending} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="outline" size="sm" loading={save.isPending && save.variables !== null} disabled={unchanged || save.isPending}>
          Сохранить срок
        </Button>
        {user.accessUntil && (
          <Button type="button" variant="outline" size="sm" loading={save.isPending && save.variables === null} disabled={save.isPending} onClick={() => save.mutate(null)}>
            Сделать бессрочным
          </Button>
        )}
      </div>
      <ErrorBanner error={save.error} />
    </form>
  );
}

function PasswordForm({ user, onSaved }: { user: AdminUser; onSaved(saved: AdminUser): void }) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(!user.hasPassword);
  const [password, setPassword] = useState("");
  const [savedPassword, setSavedPassword] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (nextPassword: string) => setUserPassword(user.id, nextPassword),
    onSuccess: (saved, nextPassword) => {
      setSavedPassword(nextPassword);
      setPassword("");
      setExpanded(false);
      onSaved(saved);
      toast.show({ message: "Пароль сохранён" });
    },
  });

  const inviteText = savedPassword
    ? buildInviteText({
        origin: typeof window !== "undefined" ? window.location.origin : "",
        email: user.email,
        password: savedPassword,
      })
    : "";

  return (
    <section className="flex flex-col items-start gap-2.5" data-testid="admin-set-password">
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-base font-semibold">{user.hasPassword ? "Пароль" : "Пароль не задан"}</h3>
        {user.hasPassword && !expanded && (
          <Button type="button" variant="outline" size="sm" onClick={() => { setExpanded(true); setSavedPassword(null); }}>
            Сменить пароль
          </Button>
        )}
      </div>

      {expanded && (
        <form
          className="flex w-full flex-col items-start gap-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (password.length >= PASSWORD_MIN_LENGTH && !save.isPending) save.mutate(password);
          }}
        >
          <div className="w-full max-w-sm">
            <TextField
              label="Новый пароль"
              type="text"
              autoComplete="new-password"
              hint={`Не короче ${PASSWORD_MIN_LENGTH} символов. Клиент выйдет на всех устройствах`}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              error={password.length > 0 && password.length < PASSWORD_MIN_LENGTH ? `Не короче ${PASSWORD_MIN_LENGTH} символов` : undefined}
            />
          </div>
          <PasswordActions password={password} onGenerate={setPassword} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="outline" size="sm" loading={save.isPending} disabled={password.length < PASSWORD_MIN_LENGTH}>
              {user.hasPassword ? "Сохранить пароль" : "Задать пароль"}
            </Button>
            {user.hasPassword && (
              <Button type="button" variant="link" size="sm" disabled={save.isPending} onClick={() => { setExpanded(false); setPassword(""); save.reset(); }}>
                Отмена
              </Button>
            )}
          </div>
          <ErrorBanner error={save.error} />
        </form>
      )}

      {savedPassword && (
        <Banner role="status" tone="neutral" data-testid="admin-password-saved">
          <div className="flex flex-col gap-2">
            <div>
              Пароль сохранён: <code className="break-all font-mono font-semibold">{savedPassword}</code>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton text={inviteText} label="Скопировать данные для входа" />
              <Button type="button" variant="link" size="sm" onClick={() => setSavedPassword(null)}>
                Скрыть
              </Button>
            </div>
          </div>
        </Banner>
      )}
    </section>
  );
}

type CreditsMode = "grant" | "debit";
const modeOptions = [{ value: "grant", label: "Начислить" }, { value: "debit", label: "Списать" }] as const;

function CreditsForm({
  userId,
  userEmail,
  creditScale,
  currency,
  balance,
  onChanged,
  onConflictRefresh,
}: {
  userId: string;
  userEmail: string;
  creditScale: number;
  currency: Currency | null;
  balance: number;
  onChanged: (nextBalance?: number) => void;
  onConflictRefresh: () => void;
}) {
  const [mode, setMode] = useState<CreditsMode>("grant");
  const [done, setDone] = useState<(GrantResponse & { mode: CreditsMode }) | null>(null);
  const [amountText, setAmountText] = useState("");
  const [reason, setReason] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [showAmountError, setShowAmountError] = useState(false);
  const [confirmingDebit, setConfirmingDebit] = useState(false);
  const [unit, setUnit] = useState<"studio" | "money">("studio");
  const inMoney = unit === "money" && mode === "grant" && currency;
  const moneyAmount = inMoney ? moneyCredits(amountText, creditScale) : null;
  const display = { creditCurrency: currency, creditScale };
  const rawAmount = parseIntRange(amountText, 1, MAX_GRANT);
  const amount = inMoney ? (moneyAmount !== null && moneyAmount <= MAX_GRANT ? moneyAmount : null) : rawAmount;
  const debit = mode === "debit";
  const [stores] = useState(() => ({ grant: grantAttempts(tabStorage(), "grant"), debit: grantAttempts(tabStorage(), "debit") }));

  const send = useMutation({
    mutationFn: (input: { mode: CreditsMode; amount: number; reason: string; expiresAt: string | null; clientId: string }) =>
      input.mode === "debit"
        ? debitCredits(userId, { amount: input.amount, reason: input.reason || null, clientId: input.clientId })
        : grantCredits(userId, { expectedRate: inMoney ? { currency: inMoney, rate: creditScale } : undefined, amount: input.amount, reason: input.reason || null, expiresAt: input.expiresAt, clientId: input.clientId }),
    onSuccess: (result, input) => {
      stores[input.mode].forget(userId);
      setDone({ ...result, mode: input.mode });
      setShowAmountError(false);
      onChanged(result.balance);
    },
    onError: (error, input) => {
      stores[input.mode].failed(userId, error);
      if (error instanceof ApiRequestError && error.status === 409) {
        onConflictRefresh();
      }
    },
  });

  const amountError =
    showAmountError && amount === null
      ? inMoney ? (moneyAmount === null ? "Укажите сумму за целое число кредитов" : `Максимум ${formatCredits(MAX_GRANT)} кредитов`)
        : `Целое число от 1 до ${formatCredits(MAX_GRANT)}`
      : debit && amount !== null && amount > balance ? `На балансе только ${formatCredits(balance)}` : undefined;

  const nextBalance = amount !== null && (!debit || amount <= balance) ? (debit ? balance - amount : balance + amount) : null;

  const run = () => {
    if (amount === null) return;
    const sent = { amountText, reason, expiryDate };
    const expiresAt = !debit && expiryDate ? endOfDay(expiryDate) : null;
    const attempt = stores[mode].next({ userId, amount, reason: reason.trim(), expiresAt });
    send.mutate({ mode, amount, reason: reason.trim(), expiresAt, clientId: attempt.clientId }, {
      onSuccess: (res) => {
        if (res.repeated) return;
        setAmountText((c) => (c === sent.amountText ? "" : c));
        setReason((c) => (c === sent.reason ? "" : c));
        setExpiryDate((c) => (c === sent.expiryDate ? "" : c));
      },
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (send.isPending) return;
    setDone(null);
    if (amount === null || (debit && amount > balance)) return setShowAmountError(true);
    if (debit) return setConfirmingDebit(true);
    run();
  };

  const startFreshOperation = () => {
    setDone(null);
    setAmountText("");
    setReason("");
    setExpiryDate("");
    setShowAmountError(false);
    send.reset();
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} aria-label="Начисление и списание кредитов">
      <SegmentedControl
        aria-label="Что сделать с кредитами"
        options={modeOptions}
        value={mode}
        disabled={send.isPending}
        onValueChange={(next) => {
          if (inMoney) setAmountText("");
          setUnit("studio");
          setMode(next === "debit" ? "debit" : "grant");
          setShowAmountError(false);
          setDone(null);
          send.reset();
        }}
      />
      <div className="flex flex-col gap-1">
        {!debit && currency && (
          <SegmentedControl
            aria-label="В каких единицах указать сумму"
            options={[
              { value: "studio", label: "Кредиты" },
              { value: "money", label: currencyNames[currency] },
            ]}
            value={unit}
            disabled={send.isPending}
            onValueChange={(next) => {
              setUnit(next === "money" ? "money" : "studio");
              setAmountText("");
              setShowAmountError(false);
              setDone(null);
            }}
          />
        )}
        <TextField label={inMoney ? `Сумма, ${currencySymbol(inMoney)}` : "Сколько кредитов студии"} inputMode={inMoney ? "decimal" : "numeric"} value={amountText} onChange={(e) => setAmountText(e.target.value)} error={amountError} />
        {inMoney && <p className="m-0 text-xs" data-testid="money-conversion">
          1 {currencySymbol(inMoney)} = {creditRateText(creditScale)} кр.{amount !== null && `. К начислению ${formatCredits(amount)} кр. студии`}
        </p>}
        {nextBalance !== null && (
          <p className="m-0 text-xs text-[var(--yk-muted)] tabular-nums">
            Баланс студии: {formatCredits(balance)} → {formatCredits(nextBalance)} кр.
            {(currency || creditScale !== 1) && <><br />Клиент увидит {displayCredits(nextBalance, display)}{!currency && " кр."}</>}
          </p>
        )}
      </div>
      <TextField label="Причина" hint="Необязательно. Видна в истории операций" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      {!debit && (
        <div className="flex flex-col gap-2">
          <TextField
            label="Сгорят"
            hint="Необязательно: без даты кредиты бессрочные. Сгорят в конце этого дня"
            type="date"
            value={expiryDate}
            onChange={(e) => setExpiryDate(e.target.value)}
          />
          <DatePresets onPick={setExpiryDate} showClear={Boolean(expiryDate)} onClear={() => setExpiryDate("")} disabled={send.isPending} />
        </div>
      )}
      <Button type="submit" variant="primary" loading={send.isPending && !confirmingDebit}>{debit ? "Списать" : "Начислить"}</Button>
      <ErrorBanner error={send.error} />
      {done && !send.error && (done.repeated ? (
        <Banner role="status" tone="neutral" data-testid="admin-grant-repeated">
          <div className="flex flex-col items-start gap-2">
            <span>
              Эта операция уже была проведена раньше: второй раз не {done.mode === "debit" ? "списано" : "начислено"}. Баланс: {formatCredits(done.balance)}.
            </span>
            <Button type="button" variant="outline" size="sm" onClick={startFreshOperation}>
              {done.mode === "debit" ? "Начать новое списание" : "Начать новое начисление"}
            </Button>
          </div>
        </Banner>
      ) : (
        <Banner role="status" data-testid="admin-grant-done">
          {done.mode === "debit" ? "Списано" : "Начислено"} {formatSignedCredits(done.operation.amount)}. Баланс: {formatCredits(done.balance)}
        </Banner>
      ))}
      <ConfirmDialog
        open={confirmingDebit}
        title="Списать кредиты?"
        eyebrow="Списание"
        tone="danger"
        confirmLabel={`Списать ${amount === null ? "" : formatCredits(amount)}`.trim()}
        loading={send.isPending}
        onClose={() => setConfirmingDebit(false)}
        onConfirm={() => { setConfirmingDebit(false); run(); }}
      >
        У клиента <strong>{userEmail}</strong> будет списано{" "}
        <strong>{amount === null ? "" : formatSignedCredits(-amount)}</strong> кредитов. Итоговый баланс:{" "}
        <strong>{nextBalance === null ? formatCredits(balance) : formatCredits(nextBalance)}</strong> кр. Сначала уйдут кредиты со сроком. Вернуть можно только новым начислением.
      </ConfirmDialog>
    </form>
  );
}

const expiringNote = (op: CreditOperationDto) =>
  op.expiringAmount === 0 || op.kind === "expire" ? null : `из них со сроком ${formatCredits(Math.abs(op.expiringAmount))}`;

function OperationHistory({ userId }: { userId: string }) {
  const history = useInfiniteQuery({
    queryKey: adminKeys.operations(userId),
    queryFn: ({ pageParam }) => listOperations(userId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const operations = history.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <section className="flex flex-col gap-3" aria-label="История операций">
      <h2 className="m-0 text-base font-semibold">История операций</h2>
      {history.isPending ? (
        <Skeleton label="Загружаем историю" />
      ) : history.error && operations.length === 0 ? (
        <QueryLoadError
          title="История операций не загрузилась"
          message={history.error.message}
          loading={history.isFetching}
          onRetry={() => void history.refetch()}
        />
      ) : operations.length === 0 ? (
        <p className="m-0 text-sm text-[var(--yk-muted)]">Операций пока нет</p>
      ) : (
        <Table aria-label="Операции">
          <TableHead><TableRow><TableHeaderCell>Операция</TableHeaderCell><TableHeaderCell numeric>Сумма</TableHeaderCell><TableHeaderCell numeric>Баланс</TableHeaderCell></TableRow></TableHead>
          <TableBody>
            {operations.map((op) => {
              const exp = expiringNote(op);
              return (
                <TableRow key={op.id} data-testid="admin-operation-row">
                  <TableCell>
                    {operationLabels[op.kind]}
                    <span className="block text-xs font-normal opacity-70">{formatDate(op.createdAt)}</span>
                    {op.reason && <span className="block break-words text-xs font-normal">{op.reason}</span>}
                    {exp && <span className="block text-xs font-normal opacity-70">{exp}</span>}
                  </TableCell>
                  <TableCell numeric className="whitespace-nowrap">{formatSignedCredits(op.amount)}</TableCell>
                  <TableCell numeric className="whitespace-nowrap">{formatCredits(op.balanceAfter)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {history.isFetchNextPageError && <Banner tone="danger">{history.error?.message}</Banner>}
      {history.hasNextPage && (
        <Button variant="secondary" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>Показать ещё</Button>
      )}
    </section>
  );
}
