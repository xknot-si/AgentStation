// Transport-independent MCP JSON-RPC handling.
//
// The stdio and Streamable HTTP servers share this code. Identity and
// credentials are deliberately absent here: the caller chooses the tools for
// one authenticated mailbox before constructing the handler.

import { SERVER_NAME, SERVER_VERSION } from "./tools.mjs";

export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

export function negotiateProtocolVersion(requested) {
  const value = typeof requested === "string" ? requested.trim() : "";
  return SUPPORTED_PROTOCOL_VERSIONS.includes(value) ? value : DEFAULT_PROTOCOL_VERSION;
}

function structuredResult(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return { value: value ?? null };
}

function toolError(error) {
  const payload = {
    code: typeof error?.code === "string" && error.code ? error.code : "agentmail_error",
    message: String(error?.message || error || "AgentMail tool error"),
  };
  if (Number.isInteger(error?.status)) payload.status = error.status;
  if (error?.detail) payload.detail = String(error.detail);
  return payload;
}

function errorResponse(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export function createMcpHandler({ tools, instructions }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  async function handle(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return errorResponse(null, -32600, "Invalid Request");
    }
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null;
    if (message.jsonrpc !== "2.0") {
      return isRequest ? errorResponse(id, -32600, "Invalid Request") : undefined;
    }
    if (typeof method !== "string" || !method) {
      return isRequest ? errorResponse(id, -32600, "Invalid Request") : undefined;
    }

    if (method === "initialize") {
      if (!isRequest) return undefined;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions,
        },
      };
    }
    if (method === "ping") {
      return isRequest ? { jsonrpc: "2.0", id, result: {} } : undefined;
    }
    if (method === "tools/list") {
      if (!isRequest) return undefined;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools.map(({ handler: _handler, ...tool }) => tool),
        },
      };
    }
    if (method === "resources/list") {
      return isRequest ? { jsonrpc: "2.0", id, result: { resources: [] } } : undefined;
    }
    if (method === "prompts/list") {
      return isRequest ? { jsonrpc: "2.0", id, result: { prompts: [] } } : undefined;
    }
    if (method === "logging/setLevel") {
      return isRequest ? { jsonrpc: "2.0", id, result: {} } : undefined;
    }
    if (method === "tools/call") {
      if (!isRequest) return undefined;
      const name = typeof params?.name === "string" ? params.name : "";
      const tool = byName.get(name);
      if (!tool) return errorResponse(id, -32602, `Tool not found or not enabled: ${name}`);
      const args = params?.arguments ?? {};
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return errorResponse(id, -32602, "Tool arguments must be an object");
      }
      try {
        const value = await tool.handler(args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
            structuredContent: structuredResult(value),
          },
        };
      } catch (error) {
        const payload = toolError(error);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            isError: true,
            structuredContent: { error: payload },
          },
        };
      }
    }
    if (method.startsWith("notifications/")) return undefined;
    return isRequest ? errorResponse(id, -32601, `Method not found: ${method}`) : undefined;
  }

  return { handle };
}

export { toolError };
