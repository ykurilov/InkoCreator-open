import type { ImageTask, ReferenceInput, VideoTask } from "../providers/types.ts";

export async function withUploadedImages<T extends ImageTask | VideoTask>(task: T, upload: (dataUri: string) => Promise<string>): Promise<T> {
  const uploads = new Map<string, Promise<string>>();
  const urlOf = (dataUri: string) => {
    let url = uploads.get(dataUri);
    if (!url) uploads.set(dataUri, (url = upload(dataUri)));
    return url;
  };
  const pending = <I extends ReferenceInput>(input: I): I | Promise<I> =>
    input.url || !input.dataUri.startsWith("data:") ? input : urlOf(input.dataUri).then((url) => ({ ...input, url }));

  if (task.kind === "video") {
    const [frames, references] = await Promise.all([Promise.all(task.frames.map(pending)), Promise.all(task.references.map(pending))]);
    return { ...task, frames, references };
  }
  const references = await Promise.all(task.references.map(pending));
  return { ...task, references };
}
