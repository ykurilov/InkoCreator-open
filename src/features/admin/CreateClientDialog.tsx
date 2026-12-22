import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { Banner, Button, Dialog, TextField } from "@ykurilov/ds-react";
import { Link, useLocation } from "wouter";
import { MAX_GRANT, type AdminUser, type CreateUserBody } from "@shared/api/admin";
import { PASSWORD_MIN_LENGTH } from "@shared/password-rules";
import { adminKeys, createUser } from "./admin-api";
import { DatePresets, ErrorBanner, KeySetSelect, PasswordActions, parseIntRange } from "./admin-ui";
import { CopyButton } from "./CopyButton";
import { buildInviteText, endOfDay, formatCredits, generatePassword } from "./format";
import { parseMarkup } from "./markup";
import { useKeySets, usePricing } from "./queries";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function CreateClientDialog({ open, onClose, onCreated }: { open: boolean; onClose(): void; onCreated(user: AdminUser): void }) {
  return open ? <CreateClientForm onClose={onClose} onCreated={onCreated} /> : null;
}

function CreateClientForm({ onClose, onCreated }: { onClose(): void; onCreated(user: AdminUser): void }) {
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const keySets = useKeySets();
  const pricing = usePricing();
  const [form, setForm] = useState(() => ({
    email: "",
    name: "",
    password: generatePassword(),
    keySetId: "",
    markupText: "",
    accessUntil: "",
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
  const markup = parseMarkup(form.markupText);
  const hasAmountInput = form.amountText.trim() !== "";
  const amount = hasAmountInput ? parseIntRange(form.amountText, 1, MAX_GRANT) : null;
  const amountInvalid = hasAmountInput && amount === null;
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
    priceMarkup: markup.ok ? markup.value : null,
    accessUntil: form.accessUntil ? endOfDay(form.accessUntil) : null,
    grant: amount
      ? {
          amount,
          reason: form.reason.trim() || null,
          expiresAt: form.grantExpiry ? endOfDay(form.grantExpiry) : null,
          clientId: grantClientId.current,
        }
      : null,
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    setShowErrors(true);
    if (emailMissing || emailInvalid || passwordInvalid || !markup.ok || amountInvalid) return;
    create.mutate(buildBody());
  };

  if (created) {
    const inviteText = buildInviteText({
      origin: typeof window !== "undefined" ? window.location.origin : "",
      email: created.user.email,
      password: created.password,
      credits: created.user.balance,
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

          <div className="flex flex-col gap-2">
            <TextField
              label="Доступ до"
              type="date"
              hint="Необязательно: без даты доступ бессрочный. Закроется в конце этого дня"
              value={form.accessUntil}
              onChange={(e) => set("accessUntil")(e.target.value)}
            />
            <DatePresets
              onPick={set("accessUntil")}
              showClear={Boolean(form.accessUntil)}
              onClear={() => set("accessUntil")("")}
              disabled={create.isPending}
            />
          </div>

          <fieldset className="m-0 flex flex-col gap-3 rounded border border-[var(--yk-border)] p-3">
            <legend className="px-1 text-sm font-semibold">Стартовые кредиты</legend>
            <TextField
              label="Сколько кредитов"
              inputMode="numeric"
              hint="Необязательно"
              value={form.amountText}
              onChange={(e) => set("amountText")(e.target.value)}
              error={showErrors && amountInvalid ? `Целое число от 1 до ${formatCredits(MAX_GRANT)}` : undefined}
            />
            {hasAmountInput && (
              <>
                <div className="flex flex-col gap-2">
                  <TextField
                    label="Сгорят"
                    type="date"
                    hint="Необязательно: без даты кредиты бессрочные. Сгорят в конце этого дня"
                    value={form.grantExpiry}
                    onChange={(e) => set("grantExpiry")(e.target.value)}
                  />
                  <DatePresets
                    onPick={set("grantExpiry")}
                    extra={form.accessUntil ? { label: "До конца доступа", value: form.accessUntil } : null}
                    showClear={Boolean(form.grantExpiry)}
                    onClear={() => set("grantExpiry")("")}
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

          <details className="rounded border border-[var(--yk-border)] px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium">Дополнительно (имя, своя наценка)</summary>
            <div className="mt-3 flex flex-col gap-3">
              <TextField label="Имя" hint="Необязательно" autoComplete="off" value={form.name} onChange={(e) => set("name")(e.target.value)} />
              <TextField
                label="Индивидуальная наценка"
                inputMode="decimal"
                placeholder={pricing.data ? `Общая ×${pricing.data.priceMarkup}` : "Общая"}
                hint="Пусто — общая наценка. Цена = кредиты ElevenLabs × 0,1 × наценка"
                value={form.markupText}
                onChange={(e) => set("markupText")(e.target.value)}
                error={showErrors && !markup.ok ? markup.error : undefined}
              />
            </div>
          </details>
        </fieldset>
        <ErrorBanner error={create.error} />
      </form>
    </Dialog>
  );
}
