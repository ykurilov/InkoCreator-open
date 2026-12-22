import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { Banner, Button, TextField } from "@ykurilov/ds-react";
import { PASSWORD_MIN_LENGTH } from "@shared/password-rules";
import { api, isApiError } from "@/lib/api";
import { useSessionUser } from "@/app/session";

export function AccountSection() {
  const user = useSessionUser();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [checked, setChecked] = useState(false);
  const [done, setDone] = useState(false);

  const change = useMutation({
    mutationFn: () => api("/api/auth/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ currentPassword: current, newPassword: next }) }),
    onSuccess: () => { setCurrent(""); setNext(""); setRepeat(""); setChecked(false); setDone(true); },
  });

  const nextError = next.length < PASSWORD_MIN_LENGTH ? `Не короче ${PASSWORD_MIN_LENGTH} символов` : undefined;
  const repeatError = repeat !== next ? "Пароли не совпадают" : undefined;
  const currentError = !current ? "Введите текущий пароль" : isApiError(change.error, "invalid_credentials") ? change.error.message : undefined;
  const otherError = change.error && !isApiError(change.error, "invalid_credentials") ? change.error.message : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    setDone(false);
    if (current && !nextError && !repeatError && !change.isPending) change.mutate();
  };

  return (
    <section className="settings__section" aria-labelledby="settings-password-title" data-testid="settings-account">
      <form className="settings__group" onSubmit={submit} noValidate>
        <div className="settings__group-text">
          <h2 id="settings-password-title" className="settings__title">Пароль</h2>
          <p className="settings__hint">Вход по почте <b>{user.email}</b>. После смены пароля другие устройства выйдут из студии, это останется.</p>
        </div>
        <TextField label="Текущий пароль" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} error={checked || change.error ? currentError : undefined} />
        <TextField label="Новый пароль" type="password" autoComplete="new-password" hint={`Не короче ${PASSWORD_MIN_LENGTH} символов`} value={next} onChange={(e) => setNext(e.target.value)} error={checked ? nextError : undefined} />
        <TextField label="Новый пароль ещё раз" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} error={checked ? repeatError : undefined} />
        {otherError && <Banner tone="danger">{otherError}</Banner>}
        {done && <Banner role="status" tone="neutral">Пароль изменён</Banner>}
        <div><Button type="submit" loading={change.isPending}>Сменить пароль</Button></div>
      </form>
    </section>
  );
}
