// Обработчик Stateless Streamable HTTP MCP (JSON-RPC 2.0).
import { ZodError } from "zod";
import { logError } from "../error-log/index.ts";
import { HttpError } from "../http/errors.ts";
import { findMcpTool, MCP_TOOL_DEFINITIONS, type ToolContext } from "./tools.ts";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export const MCP_INSTRUCTIONS =
  "InkoCreator — студия генерации изображений и видео. Сначала проверьте баланс (get_balance) и список доступных моделей с ценами (list_models). Для запуска используйте generate_image или generate_video (рекомендуется передавать clientId и maxPrice), а результат получайте через get_generation с waitSeconds.";

type JsonRpcId = string | number | null;

export type JsonRpcSuccess = { jsonrpc: "2.0"; id: JsonRpcId; result: unknown };
export type JsonRpcErrorResponse = { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

export type McpHttpOutcome =
  | { status: 202; body: null }
  | { status: 200 | 400; body: JsonRpcSuccess | JsonRpcErrorResponse };

export function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcErrorResponse {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

export function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function handleMcpMessage(rawBody: string, ctx: ToolContext): Promise<McpHttpOutcome> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: jsonRpcError(null, -32700, "Parse error") };
  }

  if (!isPlainObject(parsed)) {
    return { status: 400, body: jsonRpcError(null, -32600, "Invalid Request") };
  }

  const hasId = "id" in parsed && parsed.id !== undefined;
  const id: JsonRpcId = hasId && isValidId(parsed.id) ? parsed.id : null;

  if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || parsed.method.length === 0) {
    return { status: 400, body: jsonRpcError(id, -32600, "Invalid Request") };
  }
  if (hasId && !isValidId(parsed.id)) {
    return { status: 400, body: jsonRpcError(null, -32600, "Invalid Request") };
  }
  if (parsed.params !== undefined && parsed.params !== null && !isPlainObject(parsed.params)) {
    return { status: 400, body: jsonRpcError(id, -32600, "Invalid Request") };
  }

  // Любые JSON-RPC уведомления (без id) принимаются с 202 Accepted без тела.
  if (!hasId) {
    return { status: 202, body: null };
  }

  const params = isPlainObject(parsed.params) ? parsed.params : {};

  switch (parsed.method) {
    case "initialize": {
      return {
        status: 200,
        body: jsonRpcResult(id, {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: "inkocreator", version: "1.0.0" },
          instructions: MCP_INSTRUCTIONS,
        }),
      };
    }

    case "ping": {
      return { status: 200, body: jsonRpcResult(id, {}) };
    }

    case "tools/list": {
      return { status: 200, body: jsonRpcResult(id, { tools: MCP_TOOL_DEFINITIONS }) };
    }

    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string" || !name) {
        return { status: 200, body: jsonRpcError(id, -32602, "Invalid params: missing tool name") };
      }
      const tool = findMcpTool(name);
      if (!tool) {
        return { status: 200, body: jsonRpcError(id, -32602, `Unknown tool: ${name}`) };
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(args)) {
        return { status: 200, body: jsonRpcError(id, -32602, "Invalid params: arguments must be an object") };
      }

      try {
        const result = await tool.handler(ctx, args);
        return {
          status: 200,
          body: jsonRpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          }),
        };
      } catch (error) {
        if (error instanceof HttpError) {
          return {
            status: 200,
            body: jsonRpcResult(id, {
              content: [{ type: "text", text: error.message }],
              isError: true,
            }),
          };
        }
        if (error instanceof ZodError) {
          const message =
            error.issues.map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message)).join("; ") ||
            "Проверьте параметры";
          return {
            status: 200,
            body: jsonRpcResult(id, {
              content: [{ type: "text", text: message }],
              isError: true,
            }),
          };
        }
        logError("client_mcp.tool_failed", error, {
          module: "client-mcp",
          userId: ctx.userId,
          details: { tool: name },
        });
        return {
          status: 200,
          body: jsonRpcResult(id, {
            content: [{ type: "text", text: "Что-то пошло не так при выполнении инструмента. Попробуйте ещё раз" }],
            isError: true,
          }),
        };
      }
    }

    default: {
      return { status: 200, body: jsonRpcError(id, -32601, `Method not found: ${parsed.method}`) };
    }
  }
}
