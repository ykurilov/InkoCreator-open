export type ProviderName = "elevenlabs";

export type FailureCode =
  | "content_rejected"
  | "invalid_request"
  | "provider_unavailable"
  | "provider_no_funds"
  | "provider_misconfigured"
  | "timeout"
  | "reference_rejected"
  | "model_unavailable"
  | "unknown";

export type ReferenceInput = { referenceId?: string; dataUri: string; url?: string };

export type ImageTask = {
  kind?: "image";
  taskId: string;
  modelId: string;
  prompt: string;
  width?: number;
  height?: number;
  resolution: string;
  aspect?: string;
  quality?: string;
  background?: "transparent";
  count: number;
  references: ReferenceInput[];
  endUser?: string;
  deadlineAt?: number;
};

export type VideoTask = {
  kind: "video";
  taskId: string;
  modelId: string;
  prompt: string;
  duration: number;
  size: { width: number; height: number } | { resolution: string } | null;
  resolution?: string;
  aspect?: string;
  sound?: boolean;
  frames: ({ slot: "first" | "last" } & ReferenceInput)[];
  references: ReferenceInput[];
  videoReferences?: { mediaId: string; bytes?: number; durationMs?: number }[];
  audioReferences?: { mediaId: string; bytes?: number; durationMs?: number }[];
  count: number;
};

export type GenerationTask = ImageTask | VideoTask;

export type SubmitOptions = {
  beforeSubmit?: () => Promise<boolean>;
  touch?: () => Promise<void>;
  onExternalId?: (externalId: string) => Promise<void>;
  onActualProviderCredits?: (actualProviderCredits: number) => void;
};

export type SubmitOutcome =
  | { kind: "accepted"; externalId?: string; immediateEvent?: ProviderEvent }
  | { kind: "rejected"; code: FailureCode; message: string; keyRefused?: boolean }
  | { kind: "retry_later"; afterMs: number; renewKey?: boolean }
  | { kind: "cancelled" };

export type ProviderEvent =
  | { kind: "image"; taskId: string; imageId: string; url: string; costUsd: number | null }
  | { kind: "video"; taskId: string; videoId: string; url: string; costUsd: number | null }
  | { kind: "failed"; taskId: string; code: FailureCode; message: string }
  | { kind: "processing"; taskId: string }
  | { kind: "unknown_task"; taskId: string };

export type PollOptions = {
  verifyUnknown?: boolean;
  onBackoff?: (retryAfterMs: number) => void;
  onEvent?: (event: ProviderEvent) => Promise<void> | void;
  onTaskError?: (taskId: string, retryAfterMs: number) => void;
  kinds?: ReadonlyMap<string, "image" | "video">;
  readSyncEvent?: (taskId: string) => Promise<ProviderEvent | null>;
  onActualProviderCredits?: (taskId: string, actualProviderCredits: number) => void;
};

export class MediaUploadError extends Error {
  readonly name = "MediaUploadError";
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code?: FailureCode,
    readonly keyRefused = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class ProviderPollError extends Error {
  constructor(message: string, readonly retryAfterMs: number, readonly abortBatch = false) {
    super(message);
  }
}

export type FetchedResult = { bytes: Buffer; contentType: string | null };
export type FetchedResultStream = { stream: ReadableStream<Uint8Array>; contentType: string | null; contentLength?: number | null };

export type EventSource = {
  readonly name: ProviderName;
  readonly resultHost: RegExp;
  fetchResult?(url: string, maxBytes: number): Promise<FetchedResult>;
  fetchResultStream?(url: string, maxBytes: number): Promise<FetchedResultStream>;
  release?(taskId: string): Promise<{ costUsd: number | null } | void>;
  balanceUsd?(): Promise<number>;
};

export type TaskKeyInput = { generationId: string; providerTaskId: string; variantIndex: number | null; attempt: number };

export interface GenerationProvider extends EventSource {
  readonly taskIds: "ours" | "theirs";
  readonly uncertainSubmit?: "fail";
  readonly variantsPerTask: "all" | 1;
  readonly minPollIntervalMs?: number;
  readonly minVideoPollIntervalMs?: number;
  readonly mediaTtlMs?: number;
  readonly referencesBy?: "data" | "url";
  taskKey(input: TaskKeyInput): string;
  submit(task: GenerationTask, options?: SubmitOptions): Promise<SubmitOutcome>;
  poll(taskIds: string[], options?: PollOptions): Promise<ProviderEvent[]>;
  uploadMedia(dataUri: string): Promise<string>;
  uploadImage?(dataUri: string): Promise<string>;
  settle?(): Promise<void>;
  finishedTaskIds?(): string[];
}

export type ImageProvider = GenerationProvider;
