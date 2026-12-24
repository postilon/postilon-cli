import type { ForwardingRule } from "@postilon/node";
import { list as listOf, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, truncate, when } from "../format.js";

/** `on`, `off`, or `not receiving` when the address is no longer on an inbound domain. */
const status = (r: ForwardingRule) => (!r.receiving ? "not receiving" : r.enabled ? "on" : "off");

/** `List-Id: news`, or `List-Id` for any value of it. */
const header = (r: ForwardingRule) => [r.header_name, r.header_contains].filter(Boolean).join(": ");

function ruleDetails(r: ForwardingRule): string {
  return details([
    ["ID", r.id],
    ["Received at", r.recipient],
    [r.regex ? "Sender matches" : "Sender contains", r.from_contains],
    [r.regex ? "Subject matches" : "Subject contains", r.subject_contains],
    [r.header_contains ? (r.regex ? "Header matches" : "Header contains") : "Has header", header(r)],
    ["Forward to", r.forward_to.join(", ")],
    ["Webhook", r.webhook_id],
    ["Status", status(r)],
    ["Created", when(r.created_at)],
  ]);
}

const list: Command = {
  summary: "List forwarding rules",
  async run(ctx) {
    const rules = await ctx.client().forwardingRules.list();
    ctx.print(rules, () =>
      listTable(rules, 0, "forwarding rules", ["ID", "RECEIVED AT", "FORWARD TO", "SENDER", "SUBJECT", "HEADER", "STATUS"], (r) => [
        r.id,
        r.recipient,
        truncate([...r.forward_to, r.webhook_id].filter(Boolean).join(", ")),
        r.from_contains || "any",
        r.subject_contains || "any",
        header(r) || "any",
        status(r),
      ]),
    );
  },
};

const add: Command = {
  summary: "Forward the email received at an address",
  args: ["<address>"],
  options: {
    to: { type: "string", short: "t", multiple: true },
    webhook: { type: "string" },
    "from-contains": { type: "string" },
    "subject-contains": { type: "string" },
    header: { type: "string" },
    "header-contains": { type: "string" },
    regex: { type: "boolean" },
  },
  help: [
    ["-t, --to <address>", "Up to 5 addresses to forward to; repeat or separate with commas"],
    ["--webhook <id>", "A webhook that gets email.received for this email, instead of --to or with it"],
    ["--from-contains <text>", "Only email whose sender contains this, such as @stripe.com"],
    ["--subject-contains <text>", "Only email whose subject contains this"],
    ["--header <name>", "Only email with this header, such as List-Id"],
    ["--header-contains <text>", "Only email with this in that header"],
    ["--regex", "Read the three texts as regular expressions (RE2)"],
  ],
  notes: `<address> is on one of your inbound domains; *@reply.acme.com takes every address there without a rule of its own.

Example:
  postilon forwarding add billing@reply.acme.com --to finance@acme.com --from-contains @stripe.com`,
  async run(ctx, { values, positionals: [recipient] }) {
    const to = listOf(values, "to");
    const webhook = str(values, "webhook");
    if (!to && !webhook) throw new UsageError("Pass --to, --webhook or both.");
    const from = str(values, "from-contains");
    const subject = str(values, "subject-contains");
    const header = str(values, "header");
    const headerContains = str(values, "header-contains");
    if (headerContains !== undefined && !header) throw new UsageError("--header-contains needs --header.");
    const r = await ctx.client().forwardingRules.create({
      recipient: recipient!,
      ...(to && { forward_to: to }),
      ...(webhook && { webhook_id: webhook }),
      ...(from !== undefined && { from_contains: from }),
      ...(subject !== undefined && { subject_contains: subject }),
      ...(header !== undefined && { header_name: header }),
      ...(headerContains !== undefined && { header_contains: headerContains }),
      ...(values.regex === true && { regex: true }),
    });
    ctx.print(r, () => ruleDetails(r));
  },
};

const turn = (enabled: boolean): Command => ({
  summary: enabled ? "Turn a forwarding rule on again" : "Turn a forwarding rule off, and keep it",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const r = await ctx.client().forwardingRules.update(id!, { enabled });
    ctx.print(r, () => `${enabled ? "Enabled" : "Disabled"} ${r.id}.`);
  },
});

const remove: Command = {
  summary: "Delete a forwarding rule",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const res = await ctx.client().forwardingRules.delete(id!);
    ctx.print(res, () => `Deleted ${id}.`);
  },
};

export const forwarding: Group = {
  summary: "Forward received email to other addresses",
  commands: { list, add, enable: turn(true), disable: turn(false), remove },
};
