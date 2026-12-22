import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Banner, Button, useToast } from "@ykurilov/ds-react";
import { lazyChunk } from "@/lib/lazyChunk";
import { ApiRequestError, isApiError, rememberSessionUser } from "@/lib/api";
import { ACCESS_ENDED_EVENT, isAccessEndedCode, type AccessEndedCode } from "@/lib/access-ended";
import { loadUser, signOut } from "@/lib/auth-client";
import { fetchBootstrap, primeCache, queryKeys } from "@/lib/bootstrap";
import { promptBar } from "@/features/prompt-bar/store";
import { clearDrafts, writeStored } from "./storage";

const LoginScreen = lazyChunk(() => import("./AuthScreens").then((m) => ({ default: m.LoginScreen })));
const GateScreen = lazyChunk(() => import("./AuthScreens").then((m) => ({ default: m.GateScreen })));
const SESSION_USER_KEY = "yk-session-user";
const ERROR_TEXT = "Не получилось открыть студию. Попробуйте через 15–20 секунд.";

type GateState =
  | { kind: "checking" }
  | { kind: "ready" }
  | { kind: "signed-out" }
  | { kind: "access-ended"; code: AccessEndedCode }
  | { kind: "error"; message: string };

const GateChecking = () => <div className="gate" aria-busy="true" data-testid="gate-checking" />;

export function AuthGate({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [state, setState] = useState<GateState>({ kind: "checking" });
  const started = useRef(false);
  const signedInAs = useRef<string | null>(null);

  async function start() {
    setState({ kind: "checking" });
    let outcome: Exclude<GateState, { kind: "checking" }>;
    try {
      const bootstrap = await fetchBootstrap();
      primeCache(client, bootstrap);
      promptBar.setUser(bootstrap.user.id);
      writeStored(SESSION_USER_KEY, bootstrap.user.id);
      signedInAs.current = bootstrap.user.id;
      rememberSessionUser(bootstrap.user.id);
      outcome = { kind: "ready" };
    } catch (error) {
      if (isApiError(error, "unauthenticated")) outcome = { kind: "signed-out" };
      else if (error instanceof ApiRequestError && isAccessEndedCode(error.code)) outcome = { kind: "access-ended", code: error.code };
      else outcome = { kind: "error", message: ERROR_TEXT };
    }
    if (outcome.kind === "signed-out") { clearDrafts(); writeStored(SESSION_USER_KEY, null); }
    setState(outcome);
  }

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      const mine = client.getQueryData<{ id: string }>(queryKeys.user)?.id;
      if (e.key === SESSION_USER_KEY && mine && e.newValue !== mine) location.reload();
    };
    const onVisible = async () => {
      if (document.visibilityState !== "visible" || !signedInAs.current) return;
      const user = await loadUser().catch(() => undefined);
      if (user === null || (user && user.id !== signedInAs.current)) location.reload();
    };
    const onAccessEnded = (e: Event) => {
      const code = (e as CustomEvent<unknown>).detail;
      if (isAccessEndedCode(code)) setState({ kind: "access-ended", code });
    };
    addEventListener("storage", onStorage);
    addEventListener(ACCESS_ENDED_EVENT, onAccessEnded);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      removeEventListener("storage", onStorage);
      removeEventListener(ACCESS_ENDED_EVENT, onAccessEnded);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client]);

  useEffect(() => { if (!started.current) { started.current = true; void start(); } });

  if (state.kind === "ready") return <>{children}</>;
  if (state.kind === "checking") return <GateChecking />;
  return (
    <Suspense fallback={<GateChecking />}>
      <GateProblem state={state} onRetry={() => void start()} />
    </Suspense>
  );
}

function GateProblem({ state, onRetry }: { state: Exclude<GateState, { kind: "checking" | "ready" }>; onRetry(): void }) {
  const toast = useToast();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try { await signOut(); } catch (error) {
      setSigningOut(false);
      const message = error instanceof Error && error.message ? error.message : "Не удалось выйти — проверьте связь и попробуйте ещё раз";
      setSignOutError(message);
      toast.show({ message });
    }
  };

  if (state.kind === "signed-out") return <LoginScreen onSignedIn={onRetry} />;
  if (state.kind === "access-ended") {
    const blocked = state.code === "access_blocked";
    return (
      <GateScreen
        title={blocked ? "Доступ закрыт" : "Доступ закончился"}
        text={blocked ? "Администратор закрыл доступ к студии. Чтобы вернуться, напишите администратору." : "Срок доступа к студии закончился. Чтобы продлить его, напишите администратору."}
      >
        <div className="flex w-full flex-col gap-2">
          <Button variant="secondary" loading={signingOut} onClick={() => void handleSignOut()}>Выйти</Button>
          {signOutError && <Banner tone="danger">{signOutError}</Banner>}
        </div>
      </GateScreen>
    );
  }
  return <GateScreen title="Студия не открылась" text={state.message}><Button onClick={onRetry}>Повторить</Button></GateScreen>;
}
