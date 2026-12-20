import type { SendEventParams } from "@postilon/node";
import { str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { listTable, number, when } from "../format.js";

const send: Command = {
  summary: "Send an event, starting the automations it triggers",
  options: {
    event: { type: "string" },
    email: { type: "string" },
    contact: { type: "string" },
    payload: { type: "string" },
    "idempotency-key": { type: "string" },
  },
  help: [
    ["--event <name>", "The event, such as user.created (required)"],
    ["--email <address>", "The contact's address"],
    ["--contact <id>", "The contact's ID, instead of --email"],
    ["--payload <json>", "A JSON object the automation can use, such as '{\"plan\":\"pro\"}'"],
    ["--idempotency-key <key>", "For 24 hours, the same key for the same event and contact starts no more runs"],
  ],
  notes: `Example:
  postilon events send --event user.created --email jane@example.com --payload '{"plan":"pro"}'`,
  async run(ctx, { values }) {
    const event = str(values, "event");
    const email = str(values, "email");
    const contact = str(values, "contact");
    if (!event) throw new UsageError("--event is required.");
    if (!email === !contact) throw new UsageError("Pass --email or --contact, one of them.");
    const params: SendEventParams = email ? { event, email } : { event, contact_id: contact! };
    const raw = str(values, "payload");
    if (raw !== undefined) {
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw new UsageError("--payload is not valid JSON.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new UsageError("--payload takes a JSON object.");
      params.payload = payload as Record<string, unknown>;
    }
    const idempotencyKey = str(values, "idempotency-key");
    const res = await ctx.client().events.send(params, idempotencyKey ? { idempotencyKey } : {});
    ctx.print(res, () => `Sent ${res.event}: started ${res.runs_started} automation run${res.runs_started === 1 ? "" : "s"}.`);
  },
};

const list: Command = {
  summary: "List the events automations can start on",
  async run(ctx) {
    const events = await ctx.client().events.list();
    ctx.print(events, () =>
      listTable(events, 0, "events", ["NAME", "RECEIVED (30 DAYS)", "LAST RECEIVED", "CREATED"], (e) => [
        e.name,
        number(e.received_30d),
        when(e.last_received_at) || "-",
        when(e.created_at),
      ]),
    );
  },
};

export const events: Group = { summary: "Send and list the custom events that start automations", commands: { send, list } };
