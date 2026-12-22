// Контракт HTTP API для управления персональным MCP-токеном пользователя.

export type McpTokenStatus = {
  hasToken: boolean;
  prefix: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  mcpUrl: string;
};

export type McpTokenCreated = {
  token: string;
  prefix: string;
  createdAt: string;
  mcpUrl: string;
};
