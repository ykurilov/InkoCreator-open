import { useEffect, useState } from "react";
import { CaretDownIcon, DownloadSimpleIcon } from "@phosphor-icons/react";
import { Button, Menu, useToast, type ToastApi } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import { tip } from "@/app/TipLayer";
import { downloadUrl } from "./actions";
import { fixedFormatOf, formatChoiceOf, formatHint, formatLabel, rememberDownloadFormat, useDownloadFormat, type DownloadFormat, type FormatChoice } from "./download-format";
import { photoFiles, savesThroughShare, shareFile, type ShareOutcome } from "./save-to-photos";

const PRELOAD_DELAY_MS = 400;
const viaShare = savesThroughShare(typeof navigator === "undefined" ? undefined : navigator);

function clickDownload(href: string, name = "") {
  Object.assign(document.createElement("a"), { href, download: name }).click();
}

function report(toast: ToastApi, outcome: ShareOutcome, file: File, item: FeedItem) {
  if (outcome === "needs-tap") {
    toast.show({
      message: item.kind === "video" ? "Видео готово" : "Картинка готова", actionLabel: "Сохранить", duration: 15_000,
      onAction: () => void shareFile(file).then((again) => report(toast, again === "needs-tap" ? "failed" : again, file, item)),
    });
  } else if (outcome === "unsupported") {
    const url = URL.createObjectURL(file);
    clickDownload(url, file.name);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } else if (outcome === "failed") toast.show({ message: "Не получилось сохранить. Попробуйте ещё раз." });
}

function useShareSave(item: FeedItem, enabled: boolean, format: DownloadFormat, preloadDelayMs = PRELOAD_DELAY_MS) {
  const toast = useToast();
  const [savingId, setSavingId] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || item.kind !== "image") return;
    const timer = setTimeout(() => photoFiles.preload(item.id, format).catch(() => undefined), preloadDelayMs);
    return () => clearTimeout(timer);
  }, [enabled, item.id, item.kind, format, preloadDelayMs]);

  const save = async (as: DownloadFormat = format) => {
    const ready = photoFiles.loaded(item.id, as);
    if (ready) return report(toast, await shareFile(ready), ready, item);
    setSavingId(item.id);
    try {
      const file = await photoFiles.preload(item.id, as);
      report(toast, await shareFile(file), file, item);
    } catch { toast.show({ message: "Не получилось загрузить файл. Проверьте интернет и попробуйте ещё раз." }); }
    finally { setSavingId((cur) => (cur === item.id ? null : cur)); }
  };
  return { saving: savingId === item.id, save };
}

export function SaveResultButton({ item, look, variant = "secondary", className }: { item: FeedItem; look: "icon" | "text"; variant?: "primary" | "secondary"; className?: string }) {
  const ready = item.status === "ready", choice = formatChoiceOf(item), remembered = useDownloadFormat();
  const format = choice ? remembered : "original", expiredVideo = item.kind === "video" && item.fileExpired;
  const share = useShareSave(item, viaShare && ready && !expiredVideo, format);
  if (expiredVideo) return null;

  const formatName = choice ? formatLabel(format, choice) : fixedFormatOf(item, viaShare);
  const label = `${viaShare ? "Сохранить" : "Скачать"}${formatName ? ` ${formatName}` : ""}`;
  const mainClass = look === "text" && choice ? undefined : className;
  const shape = look === "icon" ? { variant: "ghost" as const, ...tip(label) } : { variant, children: label };
  const main = !ready
    ? <Button icon={DownloadSimpleIcon} className={mainClass} disabled {...shape} />
    : viaShare
      ? <Button icon={DownloadSimpleIcon} className={mainClass} loading={share.saving} onClick={() => void share.save()} data-testid="viewer-save" {...shape} />
      : <Button icon={DownloadSimpleIcon} className={mainClass} href={downloadUrl(item.id, format)} download {...shape} />;
  if (look === "icon" || !choice) return main;

  const pick = (as: DownloadFormat) => { rememberDownloadFormat(as); if (viaShare) void share.save(as); else clickDownload(downloadUrl(item.id, as)); };
  return (
    <div className={["save-split", className].filter(Boolean).join(" ")}>
      {main}
      <Menu
        label="Формат скачивания" align="end"
        trigger={<Button variant={variant} icon={CaretDownIcon} className="save-split__more" {...tip("Формат скачивания")} />}
        entries={(["original", "jpeg"] as const).map((as) => ({ label: `${formatLabel(as, choice)} — ${formatHint(as, choice)}`, onSelect: () => pick(as) }))}
      />
    </div>
  );
}

export function SaveOtherFormatRow({ item, choice, className, onDone }: { item: FeedItem; choice: FormatChoice; className?: string; onDone?: () => void }) {
  const format = useDownloadFormat() === "jpeg" ? "original" : "jpeg";
  const share = useShareSave(item, viaShare, format, 0);
  const content = <>{viaShare ? "Сохранить" : "Скачать"} {formatLabel(format, choice)} <span className="save-format-hint">{formatHint(format, choice)}</span></>;
  const common = { variant: "link" as const, icon: DownloadSimpleIcon, className, "data-testid": "viewer-save-other-format" };
  return viaShare ? (
    <Button {...common} loading={share.saving} onClick={() => { const saved = share.save(format); rememberDownloadFormat(format); void saved.then(() => onDone?.()); }}>{content}</Button>
  ) : (
    <Button {...common} href={downloadUrl(item.id, format)} download onClick={() => { rememberDownloadFormat(format); onDone?.(); }}>{content}</Button>
  );
}
