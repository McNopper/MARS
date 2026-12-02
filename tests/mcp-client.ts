// Small test-side helpers for talking to the hub's MCP face over HTTP.
// Local-only: every URL is a loopback URL of a server started with port 0.

export interface RpcResponse {
  status: number;
  body: unknown;
}

export async function rpc(
  port: number,
  method: string,
  params?: unknown,
  id: unknown = 1,
  headers?: Record<string, string>,
): Promise<RpcResponse> {
  const isNotification = id === undefined;
  const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
  if (params !== undefined) payload.params = params;
  if (!isNotification) payload.id = id;
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  return { status: response.status, body };
}

/** Extract the text of a tools/call result. */
export function resultText(body: unknown): string {
  const envelope = body as { result?: { content?: Array<{ type?: string; text?: string }> } };
  const first = envelope.result?.content?.[0];
  return first?.text ?? "";
}

/** Extract the isError flag of a tools/call result. */
export function resultIsError(body: unknown): boolean {
  const envelope = body as { result?: { isError?: boolean } };
  return envelope.result?.isError === true;
}

/** A JSON-RPC notification: no id, no result expected. */
export async function rpcNotification(port: number, method: string): Promise<RpcResponse> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method }),
  });
  const text = await response.text();
  return { status: response.status, body: text.length > 0 ? text : null };
}
