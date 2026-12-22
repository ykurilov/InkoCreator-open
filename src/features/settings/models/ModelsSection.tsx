import { useState } from "react";
import { DotsSixVerticalIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Button, Icon, MonoNum, SegmentedControl, useToast } from "@ykurilov/ds-react";
import { orderMine, type ModelKind, type OrderMode } from "@shared/model-sets";
import { activeNoveltyIds, setOf, useModelSetActions, useModelSets, useSortable } from "@/features/model-sets";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";

const KINDS = [{ value: "image", label: "Картинки" }, { value: "video", label: "Видео" }] as const;
const MODES = [{ value: "usage", label: "По частоте" }, { value: "manual", label: "Свой порядок" }] as const;
type CatalogModel = { id: string; name: string; note: string };

export function ModelsSection() {
  const [kind, setKind] = useState<ModelKind>("image");
  const { data: catalog } = useQuery({ queryKey: queryKeys.catalog, queryFn: async () => (await fetchBootstrap()).catalog, staleTime: Infinity });
  const models: CatalogModel[] = (kind === "image" ? catalog?.models : catalog?.video?.models) ?? [];
  return (
    <section className="settings__section" aria-label="Мои модели" data-testid="settings-models">
      <SegmentedControl aria-label="Вкладка" options={KINDS} value={kind} onValueChange={(v) => setKind(v as ModelKind)} />
      <KindSets key={kind} kind={kind} models={models} />
    </section>
  );
}

function KindSets({ kind, models }: { kind: ModelKind; models: CatalogModel[] }) {
  const dto = useModelSets();
  const actions = useModelSetActions(kind);
  const toast = useToast();
  const set = setOf(dto, kind);
  const byId = new Map(models.map((m) => [m.id, m]));
  const ordered = orderMine(set, dto?.usage[kind] ?? {}, activeNoveltyIds(dto, kind)).filter((id) => byId.has(id));
  const sortable = useSortable(ordered, actions.reorder);
  const rest = models.filter((m) => !set.models.includes(m.id));

  const remove = (model: CatalogModel) => toast.show({ message: "Модель убрана", actionLabel: "Вернуть", onAction: actions.remove(model.id) });

  return (
    <>
      <div className="settings__group">
        <div className="settings__group-text">
          <h2 className="settings__title">Порядок</h2>
          <p className="settings__hint">По частоте — выше модели, которыми вы пользуетесь чаще. Свой порядок — как вы расставили, сам не меняется.</p>
        </div>
        <SegmentedControl aria-label="Порядок" options={MODES} value={set.orderMode} onValueChange={(m) => actions.setMode(m as OrderMode)} />
      </div>

      <div className="settings__group">
        <div className="settings__group-text">
          <h2 className="settings__title" id={`my-models-set-${kind}`}>В наборе <MonoNum className="my-models__count">{ordered.length}</MonoNum></h2>
          <p className="settings__hint">Эти модели первыми в окне выбора. Перетащите за ручку, чтобы поменять порядок.</p>
        </div>
        {ordered.length > 0 ? (
          <ul className="my-models__list" aria-label="В наборе" data-sortable-list="">
            {sortable.order.map((id) => {
              const model = byId.get(id)!;
              return (
                <li key={id} className={`my-models__row${sortable.draggingId === id ? " is-dragging" : ""}`} data-sortable-row="">
                  {ordered.length > 1 && (
                    <button type="button" className="my-models__grip" aria-label={`Переместить: ${model.name}`} {...sortable.gripProps(id)}>
                      <Icon icon={DotsSixVerticalIcon} size={16} />
                    </button>
                  )}
                  <span className="my-models__text"><span className="my-models__name">{model.name}</span><span className="my-models__note">{model.note}</span></span>
                  <button type="button" className="my-models__remove" aria-label={`Убрать: ${model.name}`} data-tip="Убрать из набора" onClick={() => remove(model)}>
                    <Icon icon={XIcon} size={16} />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="my-models__empty">Здесь будут модели, которыми вы пользуетесь чаще всего. Добавьте их из списка ниже</p>
        )}
      </div>

      {rest.length > 0 && (
        <div className="settings__group">
          <h2 className="settings__title">Добавить</h2>
          <ul className="my-models__list" aria-label="Добавить">
            {rest.map((model) => (
              <li key={model.id} className="my-models__row">
                <span className="my-models__text"><span className="my-models__name">{model.name}</span><span className="my-models__note">{model.note}</span></span>
                <Button variant="secondary" size="sm" icon={PlusIcon} aria-label={`Добавить: ${model.name}`} onClick={() => actions.add(model.id)}>Добавить</Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
