import { Suspense, useEffect, useState } from "react";
import { Redirect, Route, Switch, useLocation, useRoute } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import type { SettingsSection } from "@/features/settings";
import type { AdminTab } from "@/features/admin";
import { allowIdlePreload, currentConnection, visibleImages, waitForFirstScreenImages } from "@/lib/preload-policy";
import { RenderGuard } from "./RenderGuard";
import { ShellActions } from "./Shell";
import { useSessionUser } from "./session";
import { StudioPage } from "./StudioPage";
import { AdminPage, preloadCommonSections, preloadSection, SettingsPage, ViewerPage } from "./section-pages";

const ADMIN_ROUTES: { path: string; tab: AdminTab }[] = [
  { path: "/admin", tab: "users" },
  { path: "/admin/keys", tab: "keys" },
  { path: "/admin/prices", tab: "prices" },
  { path: "/admin/models", tab: "models" },
  { path: "/admin/shares", tab: "shares" },
];
const LEGACY_ADMIN_REDIRECTS: { from: string; to: string }[] = [
  { from: "/settings/admin", to: "/admin" },
  { from: "/settings/admin/keys", to: "/admin/keys" },
  { from: "/settings/admin/prices", to: "/admin/prices" },
  { from: "/settings/admin/models", to: "/admin/models" },
  { from: "/settings/admin/shares", to: "/admin/shares" },
];
const SETTINGS_ROUTES: { path: string; section: SettingsSection }[] = [
  { path: "/settings", section: "appearance" },
  { path: "/settings/models", section: "models" },
  { path: "/settings/credits", section: "credits" },
  { path: "/settings/mcp", section: "mcp" },
  { path: "/settings/account", section: "account" },
];

function usePreloadSections() {
  const client = useQueryClient();
  const [location] = useLocation();
  useEffect(() => {
    if (!allowIdlePreload(currentConnection())) return;
    const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 0));
    const cancel = window.cancelIdleCallback ?? window.clearTimeout;
    let handle: number | undefined;
    let stopped = false;
    void waitForFirstScreenImages(visibleImages).then(() => { if (!stopped) handle = idle(preloadCommonSections); });
    return () => { stopped = true; if (handle !== undefined) cancel(handle); };
  }, []);
  useEffect(() => preloadSection(client, location), [client, location]);
}

const CrashHeader = () => <div className="feed-panel__tools"><span className="feed-panel__spacer" /><ShellActions /></div>;

function GuardedViewer({ params }: { params: { id: string } }) {
  const [, navigate] = useLocation();
  return <RenderGuard place="overlay" resetKey={params.id} onClose={() => navigate("/")}><ViewerPage params={params} /></RenderGuard>;
}

function SettingsScreen({ section }: { section: SettingsSection }) {
  return (
    <main className="feed-panel" aria-label="Настройки">
      <CrashHeader />
      <div className="feed-panel__page">
        <SettingsPage section={section} />
      </div>
    </main>
  );
}

function AdminScreen({ tab, userId }: { tab?: AdminTab; userId?: string }) {
  return (
    <main className="feed-panel" aria-label="Админка">
      <CrashHeader />
      <div className="feed-panel__page overflow-y-auto">
        <AdminPage tab={tab} userId={userId} />
      </div>
    </main>
  );
}

export function AppRoutes() {
  const user = useSessionUser();
  usePreloadSections();
  const [onStudio] = useRoute("/");
  const [onViewer] = useRoute("/r/:id");
  const [studioMounted, setStudioMounted] = useState(onStudio);
  const showStudio = onStudio || (onViewer && studioMounted);
  if (showStudio !== studioMounted) setStudioMounted(showStudio);
  const [location] = useLocation();
  const admin = user.role === "admin";
  return (
    <>
      {showStudio && (
        <RenderGuard place="section" resetKey={location} header={<CrashHeader />}>
          <Suspense fallback={null}><StudioPage covered={onViewer} /></Suspense>
        </RenderGuard>
      )}
      <RenderGuard place="section" resetKey={location} header={<CrashHeader />}>
        <Suspense fallback={null}>
          <Switch>
            <Route path="/">{null}</Route>
            <Route path="/r/:id" component={GuardedViewer} />
            {SETTINGS_ROUTES.map((r) => <Route key={r.path} path={r.path}><SettingsScreen section={r.section} /></Route>)}
            {ADMIN_ROUTES.map((r) => <Route key={r.path} path={r.path}>{admin ? <AdminScreen tab={r.tab} /> : <Redirect to="/" replace />}</Route>)}
            <Route path="/admin/users/:id">{(params) => (admin ? <AdminScreen tab="users" userId={params.id} /> : <Redirect to="/" replace />)}</Route>
            {LEGACY_ADMIN_REDIRECTS.map((r) => <Route key={r.from} path={r.from}><Redirect to={admin ? r.to : "/"} replace /></Route>)}
            <Route><Redirect to="/" replace /></Route>
          </Switch>
        </Suspense>
      </RenderGuard>
    </>
  );
}
