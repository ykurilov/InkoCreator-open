// Модуль client-mcp: персональные ключи MCP и Stateless Streamable HTTP MCP (/mcp).
import type { ModuleRoutes } from "../deps.ts";
import { kick } from "../generation/index.ts";
import { clientMcpRoutes } from "./routes.ts";

export { fetchReferenceFromUrl } from "./fetch-url.ts";
export { DEFAULT_PROTOCOL_VERSION, handleMcpMessage, negotiateProtocolVersion, SUPPORTED_PROTOCOL_VERSIONS } from "./protocol.ts";
export { clientMcpRoutes } from "./routes.ts";
export { authenticateBearer, getTokenStatus, hashToken, issueToken, mcpEndpointUrl, parseBearerHeader, revokeToken } from "./tokens.ts";
export { absoluteFileUrl, MCP_TOOL_DEFINITIONS } from "./tools.ts";

export const routes: ModuleRoutes = clientMcpRoutes(kick);
