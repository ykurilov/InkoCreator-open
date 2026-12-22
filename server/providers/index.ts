import type { GenerationProvider, ProviderName } from "./types.ts";

export type {
  EventSource,
  FailureCode,
  FetchedResult,
  FetchedResultStream,
  GenerationProvider,
  ImageProvider,
  ImageTask,
  PollOptions,
  ProviderEvent,
  ProviderName,
  SubmitOutcome,
  VideoTask,
} from "./types.ts";
export { ProviderPollError } from "./types.ts";
export { ELEVENLABS_MCP_RESULT_HOST } from "./elevenlabs-mcp/index.ts";

export const REQUEST_TIMEOUT_MS = 60_000;

export type Providers = Partial<Record<ProviderName | "local", GenerationProvider>>;
