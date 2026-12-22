import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CheckIcon, DotsSixVerticalIcon, StarIcon } from "@phosphor-icons/react";
import { Button, Icon, MonoNum, SearchField, type IconComponent } from "@ykurilov/ds-react";
import { searchModels } from "@shared/model-search";
import { orderMine, type ModelKind } from "@shared/model-sets";
import { activeNoveltyIds, setOf, useModelSetActions, useModelSets } from "./hooks";
import { useSortable } from "./sortable";
import "./model-sets.css";

export type PickerModel = { id: string; name: string; note: string; meta?: ReactNode; icon: IconComponent; unavailable?: string };
type RowProps = { model: PickerModel; selected: boolean; starred: boolean; isNew: boolean; onChoose: () => void; onStar: () => void; grip?: Record<string, unknown> | null; dragging?: boolean };
const NOTICE_MS = 6000;

function ModelRow({ model, selected, starred, isNew, onChoose, onStar, grip, dragging }: RowProps) {
  return (
    <li className={`model-row${selected ? " is-selected" : ""}${grip ? " has-grip" : ""}${dragging ? " is-dragging" : ""}${model.unavailable ? " is-off" : ""}`}
      data-sortable-row={grip !== undefined ? "" : undefined} data-model-id={model.id}>
      <button type="button" className="model-row__main" onClick={onChoose} aria-current={selected || undefined} disabled={model.unavailable !== undefined}>
        <span className="model-row__icon"><Icon icon={model.icon} size={16} /></span>
        <span className="model-row__text">
          <span className="model-row__title">
            <span className="model-row__title-text">{model.name}</span>
            {isNew && <span className="model-row__new">Новое</span>}
            <span className="model-row__side">
              {model.meta && <span className="picker__meta">{model.meta}</span>}
              <span className="picker__check">{selected && <Icon icon={CheckIcon} size={16} />}</span>
            </span>
          </span>
          {model.unavailable
            ? <span className="model-row__caption model-row__caption--off">{model.unavailable}</span>
            : model.note && <span className="model-row__caption">{model.note}</span>}
        </span>
      </button>
      <button type="button" className={`model-row__star${starred ? " is-on" : ""}`} aria-pressed={starred}
        aria-label={`${starred ? "Убрать из моих моделей" : "Добавить в мои модели"}: ${model.name}`}
        data-tip={starred ? "Убрать из моих моделей" : "В мои модели"} onClick={onStar}>
        <Icon icon={StarIcon} size={16} weight={starred ? "fill" : "regular"} />
      </button>
      {grip && (
        <button type="button" className="model-row__grip" aria-label={`Переместить: ${model.name}`} data-tip="Перетащите, чтобы поменять порядок" {...grip}>
          <Icon icon={DotsSixVerticalIcon} size={16} />
        </button>
      )}
    </li>
  );
}

function Section({ label, heading, count, children }: { label: string; heading?: string; count?: number; children: ReactNode }) {
  return (
    <section className="model-picker__section" aria-label={label}>
      <h3 className="model-picker__heading yk-mono-label">{heading ?? label}{count !== undefined && <MonoNum className="model-picker__count">{count}</MonoNum>}</h3>
      {children}
    </section>
  );
}

function moveFocus(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const target = e.target as HTMLElement;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(".model-row__main")];
  if (rows.length === 0) return;
  const inSearch = target.matches("input");
  const index = rows.indexOf(target);
  if (!inSearch && index < 0) return;
  e.preventDefault();
  if (inSearch) return rows[e.key === "ArrowDown" ? 0 : rows.length - 1]!.focus();
  const next = index + (e.key === "ArrowDown" ? 1 : -1);
  if (next < 0) return e.currentTarget.querySelector<HTMLElement>("input")?.focus();
  rows[Math.min(next, rows.length - 1)]!.focus();
}

export function ModelPickerBody({ kind, models, value, onChoose, mobile }: { kind: ModelKind; models: PickerModel[]; value: string | undefined; onChoose: (modelId: string) => void; mobile: boolean }) {
  const dto = useModelSets();
  const actions = useModelSetActions(kind);
  const set = setOf(dto, kind);
  const novelties = activeNoveltyIds(dto, kind);
  const byId = new Map(models.map((m) => [m.id, m]));
  const [snapshot, setSnapshot] = useState(() => (dto ? orderMine(set, dto.usage[kind], novelties) : []));
  const [query, setQuery] = useState("");
  const [removed, setRemoved] = useState<{ name: string; undo: () => void } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (!mobile) searchRef.current?.focus(); }, [mobile]);
  useEffect(() => { if (!removed) return undefined; const t = setTimeout(() => setRemoved(null), NOTICE_MS); return () => clearTimeout(t); }, [removed]);

  const inSet = new Set(set.models);
  const mineIds = [...snapshot.filter((id) => inSet.has(id)), ...set.models.filter((id) => !snapshot.includes(id))].filter((id) => byId.has(id));
  const sortable = useSortable(mineIds, (next) => { setSnapshot(next); actions.reorder(next); });

  const toggleStar = (model: PickerModel) => {
    if (!inSet.has(model.id)) { setRemoved(null); return actions.add(model.id); }
    const undo = actions.remove(model.id);
    setRemoved({ name: model.name, undo: () => { undo(); setRemoved(null); } });
  };
  const rowOf = (model: PickerModel, extra: Partial<RowProps> = {}) => (
    <ModelRow key={model.id} model={model} selected={model.id === value} starred={inSet.has(model.id)} isNew={novelties.includes(model.id)}
      onChoose={() => onChoose(model.id)} onStar={() => toggleStar(model)} {...extra} />
  );

  const searching = query.trim().length > 0;
  const mineModels = sortable.order.map((id) => byId.get(id)!);
  const found = searching ? searchModels([...mineModels, ...models.filter((m) => !inSet.has(m.id))], query) : [];
  const current = value !== undefined && !inSet.has(value) ? byId.get(value) : undefined;
  const grippable = mineIds.length > 1;

  return (
    <div className="model-picker" onKeyDown={moveFocus} data-autofocus={mobile ? "" : undefined} tabIndex={mobile ? -1 : undefined}>
      <div className="model-picker__search">
        <SearchField ref={searchRef} aria-label="Найти модель" placeholder="Найти модель" name="model-search" autoComplete="off" kbd={null}
          value={query} onChange={(e) => setQuery(e.target.value)} onClear={() => setQuery("")} size="sm" />
      </div>

      {searching ? (
        found.length > 0 ? (
          <Section label="Найдено" heading={`Найдено: ${found.length}`}><ul className="model-picker__list">{found.map((m) => rowOf(m))}</ul></Section>
        ) : (
          <div className="model-picker__empty">
            <p>Ничего не нашлось по запросу «{query.trim()}»</p>
            <Button variant="secondary" size="sm" onClick={() => setQuery("")}>Очистить поиск</Button>
          </div>
        )
      ) : (
        <>
          {current && <Section label="Выбрано сейчас"><ul className="model-picker__list">{rowOf(current)}</ul></Section>}
          <Section label="Мои модели" count={mineModels.length}>
            {mineModels.length > 0 ? (
              <ul className="model-picker__list" data-sortable-list="">
                {mineModels.map((m) => rowOf(m, { grip: grippable ? sortable.gripProps(m.id) : null, dragging: sortable.draggingId === m.id }))}
              </ul>
            ) : (
              <p className="model-picker__hint">Отметьте звёздочкой модели ниже — они будут здесь, под рукой.</p>
            )}
            {set.orderMode === "manual" && grippable && (
              <p className="model-picker__pinned">
                Порядок закреплён ·{" "}
                <button type="button" className="model-picker__link" onClick={() => { actions.setMode("usage"); setSnapshot(orderMine({ ...set, orderMode: "usage" }, dto?.usage[kind] ?? {}, novelties)); }}>
                  Вернуть по частоте
                </button>
              </p>
            )}
          </Section>
          <Section label="Все модели" count={models.length}><ul className="model-picker__list">{models.map((m) => rowOf(m))}</ul></Section>
        </>
      )}

      {removed && (
        <div className="model-picker__notice" role="status">
          <span>Модель убрана</span>
          <button type="button" className="model-picker__link" onClick={removed.undo}>Вернуть</button>
        </div>
      )}
    </div>
  );
}
