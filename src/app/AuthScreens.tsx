import { useState, type FormEvent, type ReactNode } from "react";
import { Banner, Button, TextField } from "@ykurilov/ds-react";
import { quietApi } from "@/lib/api";
import { AppMark } from "./AppMark";

export function LoginScreen({ onSignedIn }: { onSignedIn(): void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!email.trim() || !password) return setError("Введите почту и пароль");
    setBusy(true);
    setError(null);
    try {
      await quietApi("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: email.trim(), password }) });
      onSignedIn();
    } catch (failure) {
      setBusy(false);
      setPassword("");
      setError(failure instanceof Error ? failure.message : "Не получилось войти. Попробуйте ещё раз");
    }
  };

  return (
    <main className="gate">
      <form className="gate__card gate__form" onSubmit={(e) => void submit(e)} noValidate aria-label="Вход">
        <AppMark size={40} />
        <h1 className="gate__title">Вход в InkoCreator</h1>
        <p className="gate__text">Почту и пароль выдаёт администратор студии.</p>
        <TextField label="Почта" type="email" name="email" autoComplete="username" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextField label="Пароль" type="password" name="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <Banner tone="danger">{error}</Banner>}
        <div className="gate__actions"><Button type="submit" loading={busy}>Войти</Button></div>
      </form>
    </main>
  );
}

export function GateScreen({ title, text, children }: { title: string; text: ReactNode; children: ReactNode }) {
  return (
    <main className="gate">
      <div className="gate__card">
        <AppMark size={40} />
        <h1 className="gate__title">{title}</h1>
        <p className="gate__text">{text}</p>
        <div className="gate__actions">{children}</div>
      </div>
    </main>
  );
}
