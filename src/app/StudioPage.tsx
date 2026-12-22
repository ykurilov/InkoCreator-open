import { useEffect, useLayoutEffect, useRef } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { MonoLabel, MonoNum, ScrollArea } from "@ykurilov/ds-react";
import type { FeedTab } from "@shared/api/feed";
import { isFeedTab } from "@shared/api/payloads";
import { Feed } from "@/features/feed";
import { feedItems, feedQueryOptions } from "@/features/feed/cache";
import { FeedTabs } from "@/features/feed/Tabs";
import { ViewMenu } from "@/features/feed/ViewMenu";
import { useFeedTabCounts, useRefreshTab } from "@/features/feed/useFeed";
import { useStudioInsets } from "@/features/feed/useStudioInsets";
import { focusPromptInput, PromptBar, promptBar } from "@/features/prompt-bar";
import { RenderGuard } from "./RenderGuard";
import { ShellActions } from "./Shell";

const scrollPositions = new Map<FeedTab, number>();

export function StudioPage({ covered = false }: { covered?: boolean }) {
  const { data } = useInfiniteQuery(feedQueryOptions("all"));
  const requested = new URLSearchParams(useSearch()).get("tab");
  const tab: FeedTab = isFeedTab(requested) ? requested : "all";
  const [, navigate] = useLocation();
  const counts = useFeedTabCounts();
  const refreshTab = useRefreshTab();
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  useStudioInsets(headerRef, dockRef);

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollPositions.get(tab) ?? 0;
  }, [tab]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const remember = () => scrollPositions.set(tab, el.scrollTop);
    el.addEventListener("scroll", remember, { passive: true });
    return () => el.removeEventListener("scroll", remember);
  }, [tab]);

  const selectTab = (next: FeedTab) => {
    if (next === tab) return;
    if (next === "videos") promptBar.setMode("video");
    if (next === "images") promptBar.setMode("image");
    scrollPositions.delete(next);
    navigate(next === "all" ? "/" : `/?tab=${next}`, { replace: true });
    refreshTab(next);
  };
  const pendingCount = feedItems(data).filter((item) => item.status === "pending").length;
  return (
    <main className="feed-panel" aria-label="Лента результатов" inert={covered}>
      <h1 className="visually-hidden">Студия</h1>
      <div className="feed-panel__tools" ref={headerRef}>
        <div className="feed-panel__filters">
          <FeedTabs value={tab} onChange={selectTab} counts={counts} />
          <ViewMenu />
        </div>
        <ShellActions>
          {pendingCount > 0 && <MonoLabel className="feed-tools__pending" data-testid="pending-count">В работе <MonoNum>{pendingCount}</MonoNum></MonoLabel>}
        </ShellActions>
      </div>
      <ScrollArea label="Результаты" className="feed-scroll" ref={scrollRef}>
        <RenderGuard place="block" resetKey={tab}>
          <Feed tab={tab} onCreate={(kind) => { promptBar.setMode(kind); focusPromptInput(); }} />
        </RenderGuard>
      </ScrollArea>
      <div className="prompt-dock" ref={dockRef}><PromptBar /></div>
    </main>
  );
}
