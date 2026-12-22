import type { CropFrame } from "@shared/crop";
import type { AnnotationFont } from "@shared/photo-edit/annotation-text";
import { annotationPaths, type Annotation, type ImageSize } from "@shared/photo-edit/annotations";
import { canvasToJpegUrl, loadImage, makeCanvas } from "../editor-shared";
import { releaseThumb } from "../saving-thumb";

export async function drawNotesOnThumb(url: string, notes: readonly Annotation[], image: ImageSize, view: CropFrame, font: AnnotationFont | null): Promise<string | null> {
  if (!notes.length) return url;
  try {
    const picture = await loadImage(url);
    const { canvas, ctx } = makeCanvas(picture.naturalWidth, picture.naturalHeight);
    ctx!.drawImage(picture, 0, 0);
    ctx!.setTransform(canvas.width / view.width, 0, 0, canvas.height / view.height, (-view.left * canvas.width) / view.width, (-view.top * canvas.height) / view.height);
    for (const note of notes) {
      for (const path of annotationPaths(note, image, font)) {
        const shape = new Path2D(path.d);
        ctx!.globalAlpha = path.opacity ?? 1;
        if (path.stroke) {
          ctx!.strokeStyle = path.stroke;
          ctx!.lineWidth = path.strokeWidth ?? 1;
          ctx!.lineJoin = path.join ?? "miter";
          ctx!.lineCap = path.cap ?? "butt";
          ctx!.stroke(shape);
        }
        if (path.fill) { ctx!.fillStyle = path.fill; ctx!.fill(shape, "nonzero"); }
      }
    }
    return canvasToJpegUrl(canvas);
  } finally {
    releaseThumb(url);
  }
}
