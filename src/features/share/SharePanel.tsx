import { CopyIcon, GlobeSimpleIcon, LinkBreakIcon, PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { Banner, Button, useToast } from "@ykurilov/ds-react";
import { usePublish, useShareStatus, useUnpublish } from "./queries";
import "./share.css";

const canSend = () => typeof navigator !== "undefined" && typeof navigator.share === "function";
const errorText = (error: unknown) => (error instanceof Error ? error.message : "Что-то пошло не так. Попробуйте ещё раз");

export function SharePanel({ resultId }: { resultId: string }) {
  const toast = useToast();
  const status = useShareStatus(resultId, true);
  const publish = usePublish(resultId);
  const unpublish = useUnpublish(resultId);

  if (status.isPending) return <p className="share-panel__note" data-testid="share-loading">Проверяем работу…</p>;
  if (status.isError) return <Banner tone="danger">{errorText(status.error)}</Banner>;

  const { publishable, reason, url } = status.data;
  if (!url && !publishable) return <p className="share-panel__note" data-testid="share-unavailable">{reason}</p>;

  if (!url) {
    return (
      <div className="share-panel" data-testid="share-panel">
        <p className="share-panel__lead">Работа появится на открытой странице по ссылке — в полном качестве. Промпт, модель и ваше имя там не видны.</p>
        {publish.isError && <Banner tone="danger">{errorText(publish.error)}</Banner>}
        <Button variant="primary" icon={GlobeSimpleIcon} loading={publish.isPending} onClick={() => publish.mutate()} data-testid="share-publish">Опубликовать</Button>
      </div>
    );
  }

  const copy = async () => {
    try { await navigator.clipboard.writeText(url); toast.show({ message: "Ссылка скопирована" }); }
    catch { toast.show({ message: "Не получилось скопировать, выделите ссылку вручную" }); }
  };
  const takeDown = () => unpublish.mutate(undefined, {
    onSuccess: () => toast.show({ message: "Публикация снята, ссылка больше не открывается" }),
    onError: (err) => toast.show({ message: errorText(err) }),
  });

  return (
    <div className="share-panel" data-testid="share-panel">
      <p className="share-panel__lead">Работа опубликована. Её увидит каждый, у кого есть ссылка.</p>
      <div className="share-panel__link">
        <input className="share-panel__url" readOnly value={url} aria-label="Ссылка на публикацию" data-testid="share-url" onFocus={(e) => e.currentTarget.select()} />
        <a className="share-panel__open" href={url} target="_blank" rel="noopener" data-testid="share-open">Открыть</a>
      </div>
      <div className="share-panel__actions">
        <Button variant="primary" icon={CopyIcon} onClick={() => void copy()} data-autofocus data-testid="share-copy">Скопировать</Button>
        {canSend() && <Button variant="secondary" icon={PaperPlaneTiltIcon} onClick={() => void navigator.share({ url }).catch(() => undefined)} data-testid="share-send">Отправить</Button>}
        <Button variant="link" icon={LinkBreakIcon} loading={unpublish.isPending} onClick={takeDown} className="share-panel__takedown" data-testid="share-unpublish">Снять с публикации</Button>
      </div>
    </div>
  );
}
