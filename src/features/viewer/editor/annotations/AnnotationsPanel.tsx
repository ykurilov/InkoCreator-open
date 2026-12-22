import { useEffect } from "react";
import { TrashIcon } from "@phosphor-icons/react";
import { Button, SegmentedControl } from "@ykurilov/ds-react";
import { ANNOTATION_COLORS, LINE_STEPS, MAX_ANNOTATIONS, MAX_TEXT_LENGTH, MAX_TEXT_LINES, TEXT_STEPS } from "@shared/photo-edit/annotations";
import { tip } from "@/app/TipLayer";
import type { LineStep, TextStep } from "./annotation-draft";
import type { AnnotationsController } from "./useAnnotations";
import "./annotations.css";

function hintOf(c: AnnotationsController): string {
  if (c.full) return `Пометок уже ${MAX_ANNOTATIONS} — больше не поместится. Удалите лишнюю.`;
  if (c.selected) return c.selected.kind === "text" ? "Тяните подпись, чтобы сдвинуть" : "Тяните пометку или её точки";
  if (c.tool === "text") {
    if (c.font) return "Нажмите на картинку там, где нужна подпись";
    if (c.fontStale) return "Вышла новая версия студии — обновите страницу, чтобы ставить подписи. Несохранённая правка пропадёт.";
    return c.fontFailed ? "Шрифт подписей не загрузился" : "Загружаю шрифт подписей…";
  }
  return c.tool === "arrow" ? "Проведите от начала к острию — стрелка покажет, что изменить" : "Обведите рамкой, что изменить";
}

export function AnnotationsPanel({ c }: { c: AnnotationsController }) {
  const selectedText = c.selected?.kind === "text" ? c.selected : null;
  const showsText = (c.selected ? c.selected.kind : c.tool) === "text";

  useEffect(() => {
    if (c.editing && selectedText && !selectedText.text) c.textInput.current?.focus({ preventScroll: true });
  }, [c.editing, c.textInput, selectedText]);

  return (
    <div className="annot" data-testid="annotations-panel">
      <div className="annot__row">
        <div className="annot__colors" role="radiogroup" aria-label="Цвет">
          {ANNOTATION_COLORS.map((color) => (
            <button
              key={color.id}
              type="button"
              role="radio"
              aria-checked={(c.selected?.color ?? c.style.color) === color.id}
              className="annot__color"
              style={{ ["--swatch" as string]: color.hex }}
              onClick={() => c.setColor(color.id)}
              data-testid={`annotation-color-${color.id}`}
              {...tip(color.label)}
            />
          ))}
        </div>
      </div>
      <div className="annot__row">
        <SegmentedControl
          aria-label={showsText ? "Размер" : "Толщина"}
          size="sm"
          options={(showsText ? TEXT_STEPS : LINE_STEPS).map((step) => ({ value: step.id, label: step.label }))}
          value={showsText ? c.textStep : c.lineStep}
          onValueChange={(value) => (showsText ? c.setText(value as TextStep) : c.setLine(value as LineStep))}
          data-testid={showsText ? "annotation-size" : "annotation-width"}
        />
        <Button variant="secondary" size="sm" icon={TrashIcon} onClick={c.remove} disabled={!c.selected} data-tip="Удалить выбранную пометку (Delete)" data-testid="annotation-delete">
          Удалить
        </Button>
      </div>
      {selectedText && (
        <textarea
          ref={c.textInput}
          className="annot__text"
          rows={2}
          maxLength={MAX_TEXT_LENGTH}
          placeholder="Текст подписи"
          aria-label="Текст подписи"
          value={selectedText.text}
          onChange={(event) => c.typeText(event.target.value)}
          onFocus={c.focusText}
          onBlur={c.blurText}
          data-testid="annotation-text"
        />
      )}
      {selectedText && c.dropped.length > 0 && (
        <p className="annot__hint annot__dropped" role="status" data-testid="annotation-dropped">
          Шрифт подписей не рисует {c.dropped.join(" ")} — {c.dropped.length > 1 ? "эти знаки убраны" : "знак убран"}.
        </p>
      )}
      {selectedText && c.clipped && (
        <p className="annot__hint annot__dropped" role="status" data-testid="annotation-clipped">
          В подписи не больше {MAX_TEXT_LINES} строк — лишние убраны.
        </p>
      )}
      <p className="annot__hint" data-testid="annotation-hint">
        {hintOf(c)}
        {c.fontFailed && !c.font && (
          <>
            {" "}
            <button
              type="button"
              className="annot__retry"
              onClick={c.fontStale ? () => window.location.reload() : c.retryFont}
              data-testid={c.fontStale ? "annotation-font-reload" : "annotation-font-retry"}
            >
              {c.fontStale ? "Обновить страницу" : "Повторить"}
            </button>
          </>
        )}
      </p>
    </div>
  );
}
