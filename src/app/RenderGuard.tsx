import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@ykurilov/ds-react";
import { reportRenderCrash } from "@/lib/pageErrorReport";
import { reloadAfterRenderCrash } from "@/lib/staleBuildReload";
import { AppMark } from "./AppMark";

type Place = "page" | "section" | "block" | "overlay";
type Props = { place: Place; children: ReactNode; resetKey?: string; onCrash?: () => void; onClose?: () => void; header?: ReactNode };
type State = { failed: boolean; newVersion: boolean; resetKey?: string };

export class RenderGuard extends Component<Props, State> {
  state: State = { failed: false, newVersion: false, resetKey: this.props.resetKey };
  static getDerivedStateFromError(): Partial<State> { return { failed: true, newVersion: false }; }
  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { resetKey: props.resetKey, failed: false, newVersion: false };
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportRenderCrash(error, info.componentStack);
    this.props.onCrash?.();
    void reloadAfterRenderCrash().then((reloading) => { if (reloading && this.state.failed) this.setState({ newVersion: true }); });
  }
  render() {
    const { place, children, onClose, header } = this.props;
    if (!this.state.failed) return children;
    const notice = <RenderCrashNotice place={place} newVersion={this.state.newVersion} onClose={onClose} />;
    return place === "section" ? <main className="feed-panel" aria-label="Ошибка">{header}{notice}</main> : notice;
  }
}

function RenderCrashNotice({ place, newVersion, onClose }: { place: Place; newVersion: boolean; onClose?: () => void }) {
  const card = (
    <div className="gate__card" role="alert" data-testid="render-crash">
      <AppMark size={40} />
      <h2 className="gate__title">{newVersion ? "Вышла новая версия студии" : "Что-то пошло не так"}</h2>
      <p className="gate__text">
        {newVersion
          ? "Страница обновится сама, как только закончится начатое. Промпт и черновики сохранятся."
          : "Мы уже знаем об ошибке. Обновите страницу — промпт и черновики сохранятся."}
      </p>
      <div className="gate__actions">
        <Button onClick={() => window.location.reload()}>Обновить</Button>
        {onClose && <Button variant="secondary" onClick={onClose}>Закрыть</Button>}
      </div>
    </div>
  );
  return place === "page"
    ? <main className="gate">{card}</main>
    : <div className={`render-crash render-crash--${place === "block" ? "section" : place}`}>{card}</div>;
}
