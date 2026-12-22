import { TrashIcon, XIcon } from "@phosphor-icons/react";
import { Button, Dialog, Sheet } from "@ykurilov/ds-react";
import { useBackClosesSheet } from "@/features/prompt-bar/sheet-gestures";
import { useIsMobile } from "@/lib/useIsMobile";
import "./reference-photo.css";

type PhotoReference = { id: string; thumbUrl: string | null };
const referenceImageUrl = (id: string) => `/api/references/${id}/image`;

export function ReferencePhoto({ reference, onRemove }: { reference: PhotoReference; onRemove?: () => void }) {
  return (
    <div className="ref-photo">
      <div className="ref-photo__frame" style={reference.thumbUrl ? { backgroundImage: `url("${reference.thumbUrl}")` } : undefined}>
        <img src={referenceImageUrl(reference.id)} alt="Фото" className="ref-photo__img" data-testid="reference-photo" />
      </div>
      {onRemove && (
        <div className="ref-photo__actions">
          <Button variant="outline" size="lg" icon={TrashIcon} onClick={onRemove}>Убрать</Button>
        </div>
      )}
    </div>
  );
}

export function ReferencePhotoWindow({ reference, onClose: closeWindow, onRemove }: { reference: PhotoReference; onClose: () => void; onRemove: () => void }) {
  const mobile = useIsMobile();
  const onClose = useBackClosesSheet(mobile, closeWindow);
  const body = (
    <>
      {!mobile && <Button variant="ghost" size="sm" icon={XIcon} aria-label="Закрыть" className="ref-photo__close" onClick={onClose} />}
      <ReferencePhoto reference={reference} onRemove={() => { onClose(); onRemove(); }} />
    </>
  );
  return mobile ? <Sheet open onClose={onClose} title="Фото">{body}</Sheet> : <Dialog open onClose={onClose} title="Фото">{body}</Dialog>;
}
