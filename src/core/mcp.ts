// The MCP face: the hub's tool surface toward OpenCode instances.
// This is the ONLY module that calls Bun.serve. It answers the observed
// client sequence (verified facts, Appendix A of docs/DESIGN.md):
//   server/discover (JSON-RPC error tolerated) → initialize →
//   notifications/initialized (202) → GET /mcp (405 tolerated) →
//   tools/list → tools/call
// Plain application/json responses are accepted.
//
// Every request first passes through ONE admit function; how the caller's
// identity is read from params is supplied by the composition root (the
// OpenCode roots read params._meta["ai.opencode/sessionID"]).

import {
  TOOL_DEFINITIONS,
  createToolHandlers,
  type Caller,
  type ToolContext,
  type ToolHandler,
  type ToolResult,
} from "./tools.ts";
import type { AdmissionPolicy } from "./admission.ts";

export const PROTOCOL_VERSIONS_SPOKEN: readonly string[] = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
/** The largest request body the face reads. A tool call is small JSON. */
const MAX_BODY_BYTES = 1_048_576;
/** How many admission decisions the in-memory log keeps. */
const MAX_ADMISSION_LOG = 1000;

export interface AdmissionInput {
  /** Source IP of the join connection (from server.requestIP). */
  ip?: string;
  /** Join token from the CLUSTER_TOKEN request header. */
  token?: string;
}

export interface AdmissionDecisionLog {
  ip: string;
  allowed: boolean;
  reason: string;
}

export type AdmitFn = (
  policy: AdmissionPolicy,
  input: AdmissionInput,
) => { allowed: boolean; reason: string };

export interface McpServerOptions {
  hostname?: string;
  port: number;
  /** The admission policy consulted on every request. */
  policy: AdmissionPolicy;
  /** The one admission function every request passes through first. */
  admit: AdmitFn;
  /** In-memory audit log of every admission decision (docs/DESIGN.md §9). */
  admissionLog?: AdmissionDecisionLog[];
  context: ToolContext;
  /** Reads the caller's identity from a tools/call params object, bound to
   * the address the request came from. */
  callerOf: (params: Record<string, unknown>, sourceIP: string | undefined) => Caller;
  serverName?: string;
  serverVersion?: string;
}

export interface McpServerHandle {
  hostname: string;
  port: number;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function jsonRpcResult(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function jsonRpcError(id: unknown, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

export function createMcpHandler(
  options: McpServerOptions,
): (request: Request, server: BunServer) => Promise<Response> {
  const admissionLog = options.admissionLog ?? [];
  const handlers = createToolHandlers(options.context);
  const serverName = options.serverName ?? "mars";
  const serverVersion = options.serverVersion ?? "0.1.0";

  const dispatchToolCall = async (
    params: Record<string, unknown>,
    id: unknown,
    sourceIP: string | undefined,
  ): Promise<Response> => {
    // 1. Caller identity, as the composition root reads it from params, bound
    //    to where the request came from.
    const caller = options.callerOf(params, sourceIP);

    // 3. Dispatch.
    const name = params.name;
    const handler =
      typeof name === "string"
        ? (handlers as unknown as Record<string, ToolHandler | undefined>)[name]
        : undefined;
    if (handler === undefined) {
      return jsonRpcError(id, -32602, `unknown tool: ${String(name)}`);
    }
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    let result: ToolResult;
    try {
      result = await handler(args, caller);
    } catch (error) {
      result = {
        content: [{ type: "text", text: `tool failed: ${(error as Error).message}` }],
        isError: true,
      };
    }
    return jsonRpcResult(id, result);
  };

  return async (request: Request, server: BunServer): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (request.method === "GET") {
      // Tolerated by the client per the M0 probe; the face is POST-only.
      return new Response(JSON.stringify({ error: "method not allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json", Allow: "POST" },
      });
    }
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method not allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json", Allow: "POST" },
      });
    }

    // Admission first — EVERY request passes through one admit function
    // before anything else happens (C5/X2). The source IP comes from
    // server.requestIP, the token from the CLUSTER_TOKEN header.
    const sourceIP = server.requestIP(request)?.address;
    const token = request.headers.get("CLUSTER_TOKEN") ?? undefined;
    const decision = options.admit(options.policy, { ip: sourceIP, token });
    // The log is a ring of the most recent decisions: a long-running hub must
    // not grow it without bound.
    if (admissionLog.length >= MAX_ADMISSION_LOG) admissionLog.shift();
    admissionLog.push({
      ip: sourceIP ?? "unknown",
      allowed: decision.allowed,
      reason: decision.reason,
    });
    if (!decision.allowed) {
      return new Response(JSON.stringify({ error: "admission denied", reason: decision.reason }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    // A request body has a size cap: the face takes small JSON only.
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "payload too large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      });
    }
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "payload too large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      });
    }
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(body) as JsonRpcRequest;
    } catch {
      return jsonRpcError(null, -32700, "parse error");
    }
    // `null`, a bare string, or an array is a valid JSON document but no request.
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, "invalid request");
    }
    if (typeof parsed.method !== "string") {
      return jsonRpcError(parsed.id ?? null, -32600, "invalid request");
    }
    const isNotification = parsed.id === undefined;
    const rawParams: unknown = parsed.params;
    if (
      rawParams !== undefined &&
      (typeof rawParams !== "object" || rawParams === null || Array.isArray(rawParams))
    ) {
      return jsonRpcError(parsed.id, -32602, "invalid params");
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;

    if (isNotification) {
      // JSON-RPC notifications get no result body; 202 Accepted.
      return new Response(null, { status: 202 });
    }

    switch (parsed.method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion =
          typeof requested === "string" &&
          (PROTOCOL_VERSIONS_SPOKEN as readonly string[]).includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
        return jsonRpcResult(parsed.id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: serverVersion },
        });
      }
      case "tools/list": {
        return jsonRpcResult(parsed.id, { tools: TOOL_DEFINITIONS });
      }
      case "tools/call": {
        return dispatchToolCall(params, parsed.id, sourceIP);
      }
      default:
        // e.g. server/discover — a JSON-RPC error is tolerated by the client.
        return jsonRpcError(parsed.id, -32601, `method not found: ${parsed.method}`);
    }
  };
}

export function startMcpServer(options: McpServerOptions): McpServerHandle {
  const server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port,
    fetch: createMcpHandler(options),
  });
  return server;
}
