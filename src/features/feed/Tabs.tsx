import { useEffect, useRef, useState } from "react";
import { FilmStripIcon, HeartIcon, ImageIcon } from "@phosphor-icons/react";
import { Icon, Tab, TabList, Tabs } from "@ykurilov/ds-react";
import type { FeedTab } from "@shared/api/feed";
import { isFeedTab } from "@shared/api/payloads";
import { tip } from "@/app/TipLayer";

type Props = { value: FeedTab; onChange: (tab: FeedTab) => void; counts: Record<FeedTab, string | undefined> };

export function FeedTabs({ value, onChange, counts }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  useEffect(() => {
    const list = ref.current?.querySelector<HTMLElement>(".feed-tabs");
    if (!list) return;
    const update = () => {
      const start = list.scrollLeft > 1;
      const end = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
      setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    update();
    const observer = new ResizeObserver(update);
    for (const element of [list, ...list.children]) observer.observe(element);
    list.addEventListener("scroll", update, { passive: true });
    return () => { observer.disconnect(); list.removeEventListener("scroll", update); };
  }, []);

  return (
    <Tabs value={value} onValueChange={(next) => { if (isFeedTab(next)) onChange(next); }}>
      <div ref={ref} className="feed-tabs-scroller" data-testid="feed-tabs-scroller" data-more-start={edges.start} data-more-end={edges.end}>
        <TabList aria-label="Фильтр ленты" className="feed-tabs">
          <Tab value="all" count={counts.all}>Все</Tab>
          <Tab value="images" count={counts.images} {...tip("Изображения")}><Icon icon={ImageIcon} size={18} /></Tab>
          <Tab value="videos" count={counts.videos} {...tip("Видео")}><Icon icon={FilmStripIcon} size={18} /></Tab>
          <Tab value="favorites" count={counts.favorites} {...tip("Избранное")}><Icon icon={HeartIcon} size={18} /></Tab>
        </TabList>
      </div>
    </Tabs>
  );
}
