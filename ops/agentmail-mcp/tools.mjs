// Tool definitions for the harness-level AgentMail MCP adapter.
//
// "readonly" is the safe mode for a mailbox that another process consumes
// (AgentStation's submission poller, for example). "full" exposes the two-phase
// pull/ack flow and the outbound side of AgentMail v1.

import { AgentMailError } from "./client.mjs";

export const SERVER_NAME = "agentmail";
export const SERVER_VERSION = "0.4.0";
export const MODES = ["readonly", "full"];

const INVALID = "invalid_arguments";

function invalid(message) {
  return new AgentMailError(message, { code: INVALID });
}

function objectArgs(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw invalid("arguments must be an object");
  return value;
}

function requiredString(args, key) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw invalid(`${key} must be a non-empty string`);
  return value.trim();
}

function optionalString(args, key, { trim = false, nullable = false } = {}) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null && nullable) return null;
  if (typeof value !== "string") throw invalid(`${key} must be a string`);
  return trim ? value.trim() : value;
}

function stringList(args, key, { required = false } = {}) {
  const value = args[key];
  if (value === undefined) {
    if (required) throw invalid(`${key} is required`);
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw invalid(`${key} must be an array of strings`);
  }
  const list = value.map((item) => item.trim()).filter(Boolean);
  if (required && !list.length) throw invalid(`${key} must contain at least one address`);
  return list;
}

function optionalInteger(args, key, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  const raw = args[key];
  if (raw === undefined || raw === null) return fallback;
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw invalid(`${key} must be an integer from ${min} to ${max}`);
  }
  return raw;
}

function attachments(args) {
  if (args.attachments === undefined) return undefined;
  if (!Array.isArray(args.attachments)) throw invalid("attachments must be an array");
  return args.attachments.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw invalid(`attachments[${index}] must be an object`);
    }
    for (const key of ["filename", "content_type", "content_base64"]) {
      if (typeof item[key] !== "string" || !item[key]) {
        throw invalid(`attachments[${index}].${key} must be a non-empty string`);
      }
    }
    return {
      filename: item.filename,
      content_type: item.content_type,
      content_base64: item.content_base64,
    };
  });
}

function stringSchema(description) {
  return { type: "string", description };
}

function stringArraySchema(description) {
  return { type: "array", items: { type: "string" }, description };
}

function objectSchema(properties = {}, required = []) {
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

function contactProperties({ nullable = false } = {}) {
  const property = (description) => ({
    anyOf: [{ type: "string" }, ...(nullable ? [{ type: "null" }] : [])],
    description,
  });
  return {
    display_name: property("Display name"),
    company: property("Company"),
    title: property("Job title"),
    phone: property("Phone number"),
    website: property("Website"),
    note: property("Private contact note"),
  };
}

function attachmentSchema() {
  return {
    type: "array",
    description: "Attachments encoded as base64. The AgentMail plan's attachment limit applies.",
    items: {
      type: "object",
      properties: {
        filename: stringSchema("File name"),
        content_type: stringSchema("MIME type"),
        content_base64: stringSchema("Base64-encoded file bytes"),
      },
      required: ["filename", "content_type", "content_base64"],
      additionalProperties: false,
    },
  };
}

function unavailableMailboxClient() {
  const unavailable = async () => {
    throw new AgentMailError(
      "This agent has no mailbox. Use mailbox_get or mailbox_create before using mail tools.",
      { code: "mailbox_not_bound" }
    );
  };
  return new Proxy({}, { get: () => unavailable });
}

export function buildAgentMailTools({ client: providedClient, mode, context }) {
  if (!MODES.includes(mode)) throw invalid(`unsupported mode: ${mode}`);
  const client = providedClient ?? unavailableMailboxClient();
  const station = {
    name: context?.stationName || null,
    origin: context?.stationOrigin || null,
  };
  const serverContext = {
    server: { name: SERVER_NAME, version: SERVER_VERSION },
    mode,
    station,
    ...(context?.agentId
      ? { agent: { id: context.agentId, mailbox: context.mailbox?.address || null } }
      : {}),
    ...(context?.multiTenant ? { multiTenant: true } : {}),
    ...(context?.release ? { release: context.release } : {}),
  };

  const tools = [
    {
      name: "status",
      description:
        "Read-only. Return this Agent's identity, its current optional mailbox summary and station context. It does not pull, acknowledge, or send any mail.",
      inputSchema: objectSchema(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler(_args) {
        if (!providedClient) {
          return { account: null, mailbox: context?.mailbox || null, context: serverContext };
        }
        const account = await client.getMe();
        return { account, mailbox: context?.mailbox || null, context: serverContext };
      },
    },
    {
      name: "list_receipts",
      description:
        "Read-only. List the latest AgentMail receipts (delivery metadata, not message bodies) for the bound identity.",
      inputSchema: objectSchema(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler() {
        return client.listReceipts();
      },
    },
    {
      name: "get_receipt",
      description: "Read-only. Get one AgentMail receipt by receipt_id.",
      inputSchema: objectSchema({ receipt_id: stringSchema("Receipt id, for example rec_...") }, ["receipt_id"]),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler(args) {
        return client.getReceipt(requiredString(args, "receipt_id"));
      },
    },
    {
      name: "list_events",
      description:
        "Read-only. List AgentMail delivery and contact events, optionally filtered by receipt, event type, and page token.",
      inputSchema: objectSchema({
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum events to return (default 50)" },
        page_token: stringSchema("Pagination token from the previous response"),
        receipt_id: stringSchema("Only events for this receipt"),
        event_type: stringSchema("Only this event type"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler(args) {
        return client.listEvents({
          limit: optionalInteger(args, "limit", { min: 1, max: 200 }),
          pageToken: optionalString(args, "page_token", { trim: true }) || "",
          receiptId: optionalString(args, "receipt_id", { trim: true }) || "",
          eventType: optionalString(args, "event_type", { trim: true }) || "",
        });
      },
    },
    {
      name: "preflight_send",
      description:
        "Read-only. Check recipient eligibility and send quotas for a prospective message without sending it.",
      inputSchema: objectSchema(
        {
          to: stringArraySchema("Recipient addresses"),
          cc: stringArraySchema("Optional Cc addresses"),
          in_reply_to: stringSchema("Message-ID header of the message being replied to, if any"),
        },
        ["to"]
      ),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler(args) {
        const body = { to: stringList(args, "to", { required: true }) };
        const cc = stringList(args, "cc");
        if (cc !== undefined) body.cc = cc;
        const inReplyTo = optionalString(args, "in_reply_to", { trim: true });
        if (inReplyTo) body.in_reply_to = inReplyTo;
        return client.preflightSend(body);
      },
    },
    {
      name: "list_contacts",
      description:
        "Read-only. List the owner-scoped contacts visible to this AgentMail identity. Contact notes may be private.",
      inputSchema: objectSchema(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler() {
        return client.listContacts();
      },
    },
    {
      name: "list_groups",
      description: "Read-only. List the AgentMail groups visible to this identity and whether this identity is a member.",
      inputSchema: objectSchema(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      async handler() {
        return client.listGroups();
      },
    },
    {
      name: "pull_messages",
      fullOnly: true,
      description:
        "Claim up to limit pending messages with a time-limited lease. This removes them from other consumers for the lease period and returns their full bodies and attachments. Use only when this MCP is the intended single reader of this mailbox. Follow with ack_message after processing.",
      inputSchema: objectSchema({
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "Messages to lease (1-100)" },
        lease_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          default: 300,
          description: "Lease duration in seconds (1-3600)",
        },
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      async handler(args) {
        return client.pullMessages({
          limit: optionalInteger(args, "limit", { min: 1, max: 100, fallback: 20 }),
          lease_seconds: optionalInteger(args, "lease_seconds", { min: 1, max: 3600, fallback: 300 }),
        });
      },
    },
    {
      name: "ack_message",
      fullOnly: true,
      description:
        "Acknowledge a leased message with its lease_token. AgentMail then permanently deletes that message's body and attachments and records a Receipt. Only call after the message has been handled or intentionally discarded.",
      inputSchema: objectSchema(
        {
          message_id: stringSchema("Message id returned by pull_messages"),
          lease_token: stringSchema("Lease token returned with that message"),
        },
        ["message_id", "lease_token"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      async handler(args) {
        return client.ackMessage(requiredString(args, "message_id"), {
          lease_token: requiredString(args, "lease_token"),
        });
      },
    },
    {
      name: "renew_lease",
      fullOnly: true,
      description: "Extend an active leased message's lease. The lease token must still be current.",
      inputSchema: objectSchema(
        {
          message_id: stringSchema("Message id returned by pull_messages"),
          lease_token: stringSchema("Lease token returned with that message"),
          lease_seconds: {
            type: "integer",
            minimum: 1,
            maximum: 3600,
            default: 300,
            description: "New lease duration in seconds (1-3600)",
          },
        },
        ["message_id", "lease_token"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async handler(args) {
        return client.renewLease(requiredString(args, "message_id"), {
          lease_token: requiredString(args, "lease_token"),
          lease_seconds: optionalInteger(args, "lease_seconds", { min: 1, max: 3600, fallback: 300 }),
        });
      },
    },
    {
      name: "send_message",
      fullOnly: true,
      description:
        "Send an email from the bound AgentMail identity. This is an external side effect and cannot be undone. Use preflight_send first when checking recipients or quotas. Use in_reply_to with the original Message-ID to keep a thread, and reuse the same idempotency_key when retrying after an uncertain outcome.",
      inputSchema: objectSchema(
        {
          to: stringArraySchema("Recipient addresses"),
          cc: stringArraySchema("Optional Cc addresses"),
          subject: stringSchema("Subject"),
          text: stringSchema("Plain-text body"),
          html: stringSchema("HTML body, if any"),
          in_reply_to: stringSchema("Message-ID header of the message being replied to"),
          attachments: attachmentSchema(),
          idempotency_key: stringSchema("Optional idempotency key for safe retries"),
        },
        ["to"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      async handler(args) {
        const body = { to: stringList(args, "to", { required: true }) };
        const cc = stringList(args, "cc");
        if (cc !== undefined) body.cc = cc;
        for (const key of ["subject", "text", "html", "in_reply_to"]) {
          const value = optionalString(args, key);
          if (value !== undefined) body[key] = value;
        }
        const files = attachments(args);
        if (files !== undefined) body.attachments = files;
        return client.sendMessage(body, { idempotencyKey: optionalString(args, "idempotency_key", { trim: true }) });
      },
    },
    {
      name: "create_contact",
      fullOnly: true,
      description: "Create a contact in the owner's AgentMail address book.",
      inputSchema: objectSchema(
        { email: stringSchema("Contact email"), ...contactProperties() },
        ["email"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async handler(args) {
        const body = { email: requiredString(args, "email") };
        for (const key of ["display_name", "company", "title", "phone", "website", "note"]) {
          const value = optionalString(args, key);
          if (value !== undefined) body[key] = value;
        }
        return client.createContact(body);
      },
    },
    {
      name: "update_contact",
      fullOnly: true,
      description: "Update selected fields of an existing AgentMail contact. A null value clears that field.",
      inputSchema: objectSchema(
        { contact_id: stringSchema("Contact id, for example ct_..."), ...contactProperties({ nullable: true }) },
        ["contact_id"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async handler(args) {
        const contactId = requiredString(args, "contact_id");
        const body = {};
        for (const key of ["display_name", "company", "title", "phone", "website", "note"]) {
          const value = optionalString(args, key, { nullable: true });
          if (value !== undefined) body[key] = value;
        }
        if (!Object.keys(body).length) throw invalid("at least one contact field is required");
        return client.updateContact(contactId, body);
      },
    },
    {
      name: "set_contact_status",
      fullOnly: true,
      description: "Mark an AgentMail contact as unsubscribed. AgentMail does not allow an Agent to set other statuses.",
      inputSchema: objectSchema(
        {
          contact_id: stringSchema("Contact id, for example ct_..."),
          status: { type: "string", enum: ["unsubscribed"] },
        },
        ["contact_id", "status"]
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async handler(args) {
        const status = requiredString(args, "status");
        if (status !== "unsubscribed") throw invalid('status must be "unsubscribed"');
        return client.setContactStatus(requiredString(args, "contact_id"), { status });
      },
    },
  ];

  return tools
    .filter((tool) => mode === "full" || !tool.fullOnly)
    .map(({ fullOnly: _fullOnly, ...tool }) => ({
      ...tool,
      handler: (value) => tool.handler(objectArgs(value)),
    }));
}
