import { jobRunner, type JobRequest } from "./preview-jobs";

// Воркер живой картинки: слои «один раз на картинку» и запасной расчёт кадра — не мешают ползункам двигаться.

const run = jobRunner((message, transfer) => self.postMessage(message, { transfer: transfer ?? [] }));
self.onmessage = (event: MessageEvent<JobRequest>) => run(event.data);
