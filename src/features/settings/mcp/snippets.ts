export type McpClientId = "claude" | "codex" | "cursor" | "antigravity";

export const MCP_TOKEN_PLACEHOLDER = "ВАШ_КЛЮЧ_INKOCREATOR";

export type McpClientMeta = {
  id: McpClientId;
  label: string;
  caption: string;
};

export const MCP_CLIENTS: readonly McpClientMeta[] = [
  {
    id: "claude",
    label: "Claude Code",
    caption: "Выполните команду в терминале — Claude Code сразу подключит студию.",
  },
  {
    id: "codex",
    label: "Codex",
    caption: "Добавьте в файл ~/.codex/config.toml и перезапустите Codex.",
  },
  {
    id: "cursor",
    label: "Cursor",
    caption: "Добавьте в .cursor/mcp.json или в настройки MCP в Cursor.",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    caption: "Добавьте в файл mcp_config.json в настройках Antigravity.",
  },
];

export type McpSnippetParams = {
  mcpUrl: string;
  token: string | null;
};

function resolveToken(token: string | null): string {
  const trimmed = token?.trim();
  return trimmed ? trimmed : MCP_TOKEN_PLACEHOLDER;
}

function quoteShellSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function escapeTomlString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}

export function buildMcpSnippet(client: McpClientId, params: McpSnippetParams): string {
  const mcpUrl = params.mcpUrl.trim();
  const token = resolveToken(params.token);
  const authHeader = `Bearer ${token}`;

  switch (client) {
    case "claude":
      return `claude mcp add --transport http inkocreator ${quoteShellSingle(mcpUrl)} --header ${quoteShellSingle(`Authorization: ${authHeader}`)}`;

    case "codex":
      return [
        "[mcp_servers.inkocreator]",
        `url = "${escapeTomlString(mcpUrl)}"`,
        `http_headers = { Authorization = "${escapeTomlString(authHeader)}" }`,
      ].join("\n");

    case "cursor":
      return JSON.stringify(
        {
          mcpServers: {
            inkocreator: {
              url: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      );

    case "antigravity":
      return JSON.stringify(
        {
          mcpServers: {
            inkocreator: {
              serverUrl: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      );
  }
}

export function buildAllMcpSnippets(params: McpSnippetParams): Record<McpClientId, string> {
  return {
    claude: buildMcpSnippet("claude", params),
    codex: buildMcpSnippet("codex", params),
    cursor: buildMcpSnippet("cursor", params),
    antigravity: buildMcpSnippet("antigravity", params),
  };
}
