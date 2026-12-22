import { describe, expect, it } from "vitest";
import {
  buildAllMcpSnippets,
  buildMcpSnippet,
  MCP_CLIENTS,
  MCP_TOKEN_PLACEHOLDER,
  type McpClientId,
} from "@/features/settings/mcp/snippets";

const MCP_URL = "https://studio.example.com/mcp";
const REAL_TOKEN = "inko_live_abc123XYZ789";

describe("MCP snippets", () => {
  it("содержит все четыре клиента", () => {
    expect(MCP_CLIENTS.map((c) => c.id)).toEqual(["claude", "codex", "cursor", "antigravity"]);
  });

  it("подставляет реальный токен и адрес во все 4 сниппета", () => {
    const snippets = buildAllMcpSnippets({ mcpUrl: MCP_URL, token: REAL_TOKEN });

    expect(snippets.claude).toBe(
      `claude mcp add --transport http inkocreator '${MCP_URL}' --header 'Authorization: Bearer ${REAL_TOKEN}'`,
    );

    expect(snippets.codex).toBe(
      [
        "[mcp_servers.inkocreator]",
        `url = "${MCP_URL}"`,
        `http_headers = { Authorization = "Bearer ${REAL_TOKEN}" }`,
      ].join("\n"),
    );

    const cursorJson = JSON.parse(snippets.cursor);
    expect(cursorJson).toEqual({
      mcpServers: {
        inkocreator: {
          url: MCP_URL,
          headers: {
            Authorization: `Bearer ${REAL_TOKEN}`,
          },
        },
      },
    });

    const antigravityJson = JSON.parse(snippets.antigravity);
    expect(antigravityJson).toEqual({
      mcpServers: {
        inkocreator: {
          serverUrl: MCP_URL,
          headers: {
            Authorization: `Bearer ${REAL_TOKEN}`,
          },
        },
      },
    });
  });

  it("подставляет плейсхолдер, когда токен null или пустой", () => {
    const clients: McpClientId[] = ["claude", "codex", "cursor", "antigravity"];

    for (const token of [null, "", "   "]) {
      for (const client of clients) {
        const snippet = buildMcpSnippet(client, { mcpUrl: MCP_URL, token });
        expect(snippet).toContain(MCP_URL);
        expect(snippet).toContain(`Bearer ${MCP_TOKEN_PLACEHOLDER}`);
      }
    }
  });

  it("генерирует валидный JSON для Cursor и Antigravity с плейсхолдером", () => {
    const cursor = JSON.parse(buildMcpSnippet("cursor", { mcpUrl: MCP_URL, token: null }));
    const antigravity = JSON.parse(buildMcpSnippet("antigravity", { mcpUrl: MCP_URL, token: null }));

    expect(cursor.mcpServers.inkocreator.url).toBe(MCP_URL);
    expect(cursor.mcpServers.inkocreator.headers.Authorization).toBe(`Bearer ${MCP_TOKEN_PLACEHOLDER}`);

    expect(antigravity.mcpServers.inkocreator.serverUrl).toBe(MCP_URL);
    expect(antigravity.mcpServers.inkocreator.headers.Authorization).toBe(`Bearer ${MCP_TOKEN_PLACEHOLDER}`);
  });

  it("безопасно экранирует одинарные кавычки в shell-команде и управляющие символы в TOML", () => {
    const trickyUrl = "https://studio.example.com/a'b/mcp";
    const trickyToken = `inko_a'b"c\\d\ne\rf\tg`;

    const claude = buildMcpSnippet("claude", { mcpUrl: trickyUrl, token: trickyToken });
    expect(claude).toBe(
      `claude mcp add --transport http inkocreator 'https://studio.example.com/a'\\''b/mcp' --header 'Authorization: Bearer inko_a'\\''b"c\\d\ne\rf\tg'`,
    );

    const codex = buildMcpSnippet("codex", { mcpUrl: trickyUrl, token: trickyToken });
    expect(codex).toBe(
      [
        "[mcp_servers.inkocreator]",
        `url = "https://studio.example.com/a'b/mcp"`,
        `http_headers = { Authorization = "Bearer inko_a'b\\"c\\\\d\\ne\\rf\\tg" }`,
      ].join("\n"),
    );
  });
});
