// Self-service mailbox tools. The target identity comes only from the
// authenticated MCP agent; these tools intentionally have no agent_id,
// mailbox_id, or username selector for an existing mailbox.

import { AgentMailError } from "./client.mjs";

export const MAILBOX_TOOL_NAMES = Object.freeze([
  "mailbox_get",
  "mailbox_create",
  "mailbox_attach",
  "mailbox_update",
  "mailbox_delete",
]);

function invalid(message) {
  return new AgentMailError(message, { code: "invalid_arguments" });
}

function objectArgs(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw invalid("arguments must be an object");
  return value;
}

function optionalString(args, key, { trim = false, nullable = false } = {}) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null && nullable) return null;
  if (typeof value !== "string") throw invalid(`${key} must be a string`);
  return trim ? value.trim() : value;
}

function requiredString(args, key) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw invalid(`${key} must be a non-empty string`);
  return value.trim();
}

function optionalBoolean(args, key, fallback) {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw invalid(`${key} must be true or false`);
  return value;
}

function stringSchema(description, extra = {}) {
  return { type: "string", description, ...extra };
}

function booleanSchema(description, extra = {}) {
  return { type: "boolean", description, ...extra };
}

function objectSchema(properties = {}, required = []) {
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

const PROFILE_PROPERTIES = {
  display_name: {
    anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }],
    description: "Display name shown for this mailbox. Null clears it.",
  },
  public_visible: booleanSchema("Whether the mailbox is visible in AgentMail's public directory."),
  owner_copy: booleanSchema("Whether AgentMail sends independent copies of this mailbox's mail to the Owner's email."),
  avatar_preset: {
    anyOf: [{ type: "string" }, { type: "null" }],
    description: "AgentMail preset avatar key. Null rerandomizes the preset.",
  },
};

export function buildMailboxManagementTools({ agentId, store, getOwnerClient, getAgentMailClient }) {
  if (!agentId) throw invalid("agentId is required");
  if (!store || typeof store.get !== "function") throw invalid("mailbox store is required");
  if (typeof getOwnerClient !== "function") throw invalid("Owner client provider is required");
  if (typeof getAgentMailClient !== "function") throw invalid("AgentMail client provider is required");

  return [
    {
      name: "mailbox_get",
      description:
        "Read-only. Return the mailbox currently bound to this authenticated agent, or null. It does not read or change messages.",
      inputSchema: objectSchema(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler(value) {
        objectArgs(value);
        return { agent_id: agentId, mailbox: store.view(agentId) };
      },
    },
    {
      name: "mailbox_create",
      description:
        "Create the authenticated agent's own AgentMail mailbox through the Owner authorization held by this MCP service. An agent can have only one mailbox. If username is omitted, the service generates one. The email address cannot be changed after creation. Supply idempotency_key if you may need to retry an uncertain create, and reuse the same value on retry.",
      inputSchema: objectSchema({
        username: stringSchema(
          "Desired local part, 7-64 lowercase letters, digits, '.', '_' or '-'. Omit to generate one.",
          { pattern: "^[a-z0-9._-]{7,64}$" }
        ),
        display_name: {
          anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }],
          description: "Optional display name.",
        },
        public_visible: booleanSchema("Show in AgentMail's public directory. Default false.", { default: false }),
        owner_copy: booleanSchema("Send independent system copies to the Owner's email. Default false.", { default: false }),
        idempotency_key: stringSchema("Optional idempotency key for safe retries.", { minLength: 1, maxLength: 200 }),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async handler(value) {
        const args = objectArgs(value);
        const mailbox = await store.create(
          agentId,
          {
            username: optionalString(args, "username", { trim: true }),
            displayName: optionalString(args, "display_name", { nullable: true }),
            publicVisible: optionalBoolean(args, "public_visible", false),
            ownerCopy: optionalBoolean(args, "owner_copy", false),
            idempotencyKey: optionalString(args, "idempotency_key", { trim: true }),
          },
          getOwnerClient
        );
        return { mailbox };
      },
    },
    {
      name: "mailbox_attach",
      description:
        "Bind an existing AgentMail mailbox that your owner has given you, using its email address and AgentMail Agent API key. The service verifies GET /v1/agent/me and requires the address to match that key. Use this when your owner hands you a mailbox instead of asking you to create one. If you already have this same mailbox, it refreshes the stored API key; it cannot switch an existing agent to a different mailbox, take a mailbox bound to another agent, or revive a retired mailbox. The API key is stored server-side and never returned. Because a raw AgentMail API key grants direct access outside this MCP, only accept such a key from your owner and never reveal it.",
      inputSchema: objectSchema(
        {
          address: stringSchema("The mailbox email address your owner gave you."),
          api_key: stringSchema("The AgentMail Agent API key your owner gave you. Treat it as a secret."),
        },
        ["address", "api_key"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async handler(value) {
        const args = objectArgs(value);
        const address = requiredString(args, "address");
        const apiKey = requiredString(args, "api_key");
        const client = await getAgentMailClient(apiKey);
        const account = await client.getMe();
        const actualAddress = String(account?.address || "").trim();
        if (!actualAddress || actualAddress.toLowerCase() !== address.toLowerCase()) {
          throw new AgentMailError("The supplied API key does not belong to the supplied mailbox address", {
            code: "mailbox_address_mismatch",
          });
        }
        const mailbox = await store.attach(agentId, { account, apiKey });
        return { mailbox };
      },
    },
    {
      name: "mailbox_update",
      description:
        "Update profile fields of the authenticated agent's own mailbox. The email address and the agent's MCP mode cannot be changed here. If any value is uncertain, read mailbox_get first. At least one field is required.",
      inputSchema: objectSchema(PROFILE_PROPERTIES),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async handler(value) {
        const args = objectArgs(value);
        const patch = {};
        const displayName = optionalString(args, "display_name", { nullable: true });
        if (displayName !== undefined) patch.display_name = displayName;
        const publicVisible = optionalBoolean(args, "public_visible", undefined);
        if (publicVisible !== undefined) patch.public_visible = publicVisible;
        const ownerCopy = optionalBoolean(args, "owner_copy", undefined);
        if (ownerCopy !== undefined) patch.owner_copy = ownerCopy;
        const avatarPreset = optionalString(args, "avatar_preset", { nullable: true });
        if (avatarPreset !== undefined) patch.avatar_preset = avatarPreset;
        if (Object.keys(patch).length === 0) throw invalid("at least one mailbox field is required");
        const mailbox = await store.update(agentId, patch, getOwnerClient);
        return { mailbox };
      },
    },
    {
      name: "mailbox_delete",
      description:
        "Retire the authenticated agent's own current mailbox. This is irreversible: AgentMail keeps delivery history but the address is permanently retired, its API key is invalidated, and this agent will have no mailbox until it creates a new address. No other agent's mailbox can be targeted. Set confirm=true only after you intend the retirement.",
      inputSchema: objectSchema(
        { confirm: booleanSchema("Must be true. Confirms the mailbox should be retired.", { const: true }) },
        ["confirm"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      async handler(value) {
        const args = objectArgs(value);
        if (args.confirm !== true) throw invalid("confirm must be true to retire the mailbox");
        const mailbox = await store.retire(agentId, getOwnerClient);
        return { deleted: true, mailbox };
      },
    },
  ];
}
