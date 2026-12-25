/** Agetor's own MCP servers in the session requests of the harnesses that speak ACP. Free of imports with side effects. */

/** The HTTP `mcpServers` entry of an ACP session request. */
export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export function acpMcpServer(url: string, token: string, name: string): AcpMcpServerHttp {
  return { type: "http", name, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] };
}

/** `initialize.result.agentCapabilities.mcpCapabilities.http === true`. */
export function httpMcpCapable(initResult: unknown): boolean {
  const caps = (initResult as { agentCapabilities?: { mcpCapabilities?: { http?: unknown } } } | null | undefined)?.agentCapabilities;
  return caps?.mcpCapabilities?.http === true;
}

/** The servers' bearer tokens: what an agent's errors may echo, so its host replaces them before a line is logged. */
export function mcpSecrets(servers: AcpMcpServerHttp[] | undefined): string[] {
  return (servers ?? []).flatMap((s) => s.headers.map((h) => h.value.replace(/^Bearer /, ""))).filter(Boolean);
}
