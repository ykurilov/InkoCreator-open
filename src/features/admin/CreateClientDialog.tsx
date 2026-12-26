import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { currencySymbol, displayCredits, moneyCredits, type Currency } from "@shared/credit-display";
import { CurrencyFields, currencyNames, defaultCreditRate } from "./CurrencyFields";
import { SegmentedControl, Banner, Button, Dialog, Switch, TextField } from "@ykurilov/ds-react";
import { Link, useLocation } from "wouter";
import { MAX_GRANT, type AdminUser, type CreateUserBody } from "@shared/api/admin";
import { PASSWORD_MIN_LENGTH } from "@shared/password-rules";
import { adminKeys, createUser } from "./admin-api";
import { AccessEndFields, DatePresets, ErrorBanner, KeySetSelect, PasswordActions, parseIntRange } from "./admin-ui";
import { CopyButton } from "./CopyButton";
import { accessEndFields, accessEndIso, buildInviteText, endOfDay, formatCredits, generatePassword } from "./format";
import { parseCreditScale } from "./markup";
import { useKeySets } from "./queries";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function CreateClientDialog({ open, onClose, onCreated }: { open: boolean; onClose(): void; onCreated(user: AdminUser): void }) {
  return open ? <CreateClientForm onClose={onClose} onCreated={onCreated} /> : null;
}

function CreateClientForm({ onClose, onCreated }: { onClose(): void; onCreated(user: AdminUser): void }) {
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const keySets = useKeySets();
  const [currency, setCurrency] = useState<Currency | "">("RUB");
  const [end, setEnd] = useState(() => accessEndFields(null));
  const [linked, setLinked] = useState(false);
  const accessUntil = accessEndIso(end);
  const [money, setMoney] = useState(false);
  const [mcpEnabled, setMcpEnabled] = useState(false);
  const [form, setForm] = useState(() => ({
    email: "",
    name: "",
    password: generatePassword(),
    keySetId: "",
    scaleText: defaultCreditRate(currency),
    amountText: "",
    grantExpiry: "",
    reason: "",
  }));
  const [showErrors, setShowErrors] = useState(false);
  const [created, setCreated] = useState<{ user: AdminUser; password: string } | null>(null);
  const grantClientId = useRef(crypto.randomUUID());
  const set = (key: keyof typeof form) => (value: string) => setForm((cur) => ({ ...cur, [key]: value }));

  const trimmedEmail = form.email.trim();
  const emailMissing = !trimmedEmail;
  const emailInvalid = !emailMissing && !EMAIL_RE.test(trimmedEmail);
  const scale = parseCreditScale(form.scaleText);
  const hasAmountInput = form.amountText.trim() !== "";
  const rate = currency && scale.ok ? scale.value : null;
  const display = { creditCurrency: currency || null, creditScale: rate } as const;
  const amount = money ? (rate ? moneyCredits(form.amountText, rate) : null) : parseIntRange(form.amountText, 1, MAX_GRANT);
  const amountInvalid = hasAmountInput && (amount === null || amount > MAX_GRANT);
  const passwordInvalid = form.password.length < PASSWORD_MIN_LENGTH;
  const sets = (keySets.data ?? []).filter((s) => s.enabled && !s.archived);

  const create = useMutation({
    mutationFn: (body: CreateUserBody) => createUser(body),
    onSuccess: async (user, body) => {
      setCreated({ user, password: body.password });
      queryClient.setQueryData(adminKeys.user(user.id), user);
      await queryClient.cancelQueries({ queryKey: ["admin", "users"] });
      void queryClient.invalidateQueries({ queryKey: adminKeys.all });
      onCreated(user);
    },
  });

  const buildBody = (): CreateUserBody => ({
    email: trimmedEmail,
    password: form.password,
    name: form.name.trim() || null,
    keySetId: form.keySetId || null,
    creditScale: rate,
    creditCurrency: currency || null,
    accessUntil,
    mcpEnabled,
    grant: amount
      ? {
          amount,
          reason: form.reason.trim() || null,
          expiresAt: linked ? accessUntil : form.grantExpiry ? endOfDay(form.grantExpiry) : null,
          clientId: grantClientId.current,
        }
      : null,
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    setShowErrors(true);
    if ((end.date && !accessUntil) || emailMissing || emailInvalid || passwordInvalid || (currency && !rate) || amountInvalid) return;
    create.mutate(buildBody());
  };

  if (created) {
    const inviteText = buildInviteText({
      origin: typeof window !== "undefined" ? window.location.origin : "",
      email: created.user.email,
      password: created.password,
      credits: created.user.balance,
      display: created.user,
      accessUntil: created.user.accessUntil,
    });
    const readinessNotes: string[] = [];
    if (!created.user.keySetId) readinessNotes.push("Набор MCP не выбран — генерации пока закрыты.");
    if (created.user.balance === 0) readinessNotes.push("Баланс 0 кредитов — начислите кредиты в карточке клиента.");

    return (
      <Dialog
        open
        onClose={onClose}
        title="Клиент создан"
        actions={
          <>
            <Button variant="outline" onClick={onClose}>Готово</Button>
            <Button
              variant="primary"
              onClick={() => {
                onClose();
                navigate(`/admin/users/${created.user.id}`);
              }}
            >
              Открыть карточку клиента
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3" data-testid="admin-client-created">
          <p className="m-0 text-sm">Передайте клиенту данные для входа. Пароль больше нигде не покажется, но его можно сменить в карточке клиента.</p>
          <pre className="m-0 whitespace-pre-wrap break-all rounded border border-[var(--yk-border)] p-3 text-sm">{inviteText}</pre>
          <div>
            <CopyButton variant="primary" text={inviteText} label="Скопировать данные для входа" />
          </div>
          {readinessNotes.length > 0 && (
            <Banner tone="neutral">
              <div className="flex flex-col gap-1 text-xs">
                <strong className="font-semibold">Заметка для вас (не копируется клиенту):</strong>
                {readinessNotes.map((note) => <span key={note}>{note}</span>)}
              </div>
            </Banner>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Новый клиент"
      actions={
        <>
          <Button variant="outline" onClick={onClose}>Отмена</Button>
          <Button variant="primary" type="submit" form="create-client-form" loading={create.isPending}>Создать</Button>
        </>
      }
    >
      <form id="create-client-form" className="flex flex-col gap-4" onSubmit={submit} noValidate data-testid="admin-create-client-form">
        <fieldset disabled={create.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
          <TextField
            label="Почта нового клиента"
            type="email"
            autoComplete="off"
            placeholder="почта@пример.рф"
            value={form.email}
            onChange={(e) => set("email")(e.target.value)}
            error={showErrors ? (emailMissing ? "Нужна почта" : emailInvalid ? "Укажите корректную почту" : undefined) : undefined}
            data-autofocus
          />

          <div className="flex flex-col gap-2">
            <TextField
              label="Пароль"
              type="text"
              autoComplete="new-password"
              hint={`Не короче ${PASSWORD_MIN_LENGTH} символов`}
              value={form.password}
              onChange={(e) => set("password")(e.target.value)}
              error={showErrors && passwordInvalid ? `Не короче ${PASSWORD_MIN_LENGTH} символов` : undefined}
            />
            <PasswordActions password={form.password} onGenerate={set("password")} />
          </div>

          <KeySetSelect
            value={form.keySetId}
            onChange={set("keySetId")}
            sets={sets}
            allSets={keySets.data}
            loading={keySets.isPending}
            error={keySets.error}
            onRetry={() => void keySets.refetch()}
            hint={
              sets.length === 0 && keySets.isSuccess
                ? <>Наборов пока нет — создайте на вкладке <Link href="/admin/keys">«Наборы MCP»</Link></>
                : "Без набора клиент не сможет запускать генерации. Его можно выбрать и позже"
            }
          />

          <AccessEndFields label="Доступ до" value={end} clearable disabled={create.isPending} onChange={(next) => {
            setEnd(next);
            if (!next.date) setLinked(false);
          }} />

          <CurrencyFields currency={currency} rate={form.scaleText} showErrors={showErrors}
            changeCurrency={(next) => {
              setCurrency(next);
              set("scaleText")(defaultCreditRate(next));
              if (money) set("amountText")("");
              setMoney(false);
            }} changeRate={set("scaleText")} />
          <fieldset className="m-0 flex flex-col gap-3 rounded border border-[var(--yk-border)] p-3">
            <legend className="px-1 text-sm font-semibold">Начальный баланс</legend>
            {currency && <SegmentedControl aria-label="Единицы начального баланса"
              options={[{ value: "credits", label: "Кредиты" }, { value: "money", label: currencyNames[currency] }]}
              value={money ? "money" : "credits"} onValueChange={(v) => { setMoney(v === "money"); set("amountText")(""); }} />}
            <TextField
              label={currency && money ? `Сумма, ${currencySymbol(currency)}` : "Сколько кредитов студии"}
              inputMode={money ? "decimal" : "numeric"}
              hint={amount && currency && rate && !amountInvalid ? `${formatCredits(amount)} кр. студии · клиент увидит ${displayCredits(amount, display)}` : "Необязательно"}
              value={form.amountText}
              onChange={(e) => set("amountText")(e.target.value)}
              error={showErrors && amountInvalid ? (money && amount === null ? "Укажите сумму за целое число кредитов" : `От 1 до ${formatCredits(MAX_GRANT)} кредитов`) : undefined}
            />
            {hasAmountInput && (
              <>
                <div className="flex flex-col gap-2">
                  <TextField
                    label="Сгорят"
                    type="date"
                    hint={linked ? `Вместе с доступом в ${end.time}` : "Без даты кредиты бессрочные. С указанной датой сгорят в конце дня."}
                    value={linked ? end.date : form.grantExpiry}
                    onChange={(e) => { setLinked(false); set("grantExpiry")(e.target.value); }}
                  />
                  <DatePresets
                    onPick={(date) => { setLinked(false); set("grantExpiry")(date); }}
                    extra={accessUntil ? { label: "До конца доступа", onPick: () => { setLinked(true); set("grantExpiry")(""); } } : null}
                    showClear={linked || Boolean(form.grantExpiry)}
                    onClear={() => { setLinked(false); set("grantExpiry")(""); }}
                    disabled={create.isPending}
                  />
                </div>
                <TextField
                  label="Комментарий"
                  hint="Виден в истории операций"
                  maxLength={500}
                  value={form.reason}
                  onChange={(e) => set("reason")(e.target.value)}
                />
              </>
            )}
          </fieldset>

          <TextField label="Имя" hint="Необязательно" autoComplete="off" value={form.name} onChange={(e) => set("name")(e.target.value)} />

          <div className="flex flex-col gap-1">
            <Switch checked={mcpEnabled} onCheckedChange={setMcpEnabled} data-testid="create-client-mcp-switch">
              Доступ к ИИ-агенту (MCP)
            </Switch>
            <p className="m-0 text-xs text-[var(--yk-muted)]">Можно включить сразу или позже в карточке клиента</p>
          </div>
        </fieldset>
        <ErrorBanner error={create.error} />
      </form>
    </Dialog>
  );
}
