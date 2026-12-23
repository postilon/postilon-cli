import type { ForwardingRule } from "@postilon/node";
import { list as listOf, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, truncate, when } from "../format.js";

/** `on`, `off`, or `not receiving` when the address is no longer on an inbound domain. */
const status = (r: ForwardingRule) => (!r.receiving ? "not receiving" : r.enabled ? "on" : "off");

function ruleDetails(r: ForwardingRule): string {
  return details([
    ["ID", r.id],
    ["Received at", r.recipient],
    ["Sender contains", r.from_contains],
    ["Subject contains", r.subject_contains],
    ["Forward to", r.forward_to.join(", ")],
    ["Status", status(r)],
    ["Created", when(r.created_at)],
  ]);
}

const list: Command = {
  summary: "List forwarding rules",
  async run(ctx) {
    const rules = await ctx.client().forwardingRules.list();
    ctx.print(rules, () =>
      listTable(rules, 0, "forwarding rules", ["ID", "RECEIVED AT", "FORWARD TO", "SENDER", "SUBJECT", "STATUS"], (r) => [
        r.id,
        r.recipient,
        truncate(r.forward_to.join(", ")),
        r.from_contains || "any",
        r.subject_contains || "any",
        status(r),
      ]),
    );
  },
};

const add: Command = {
  summary: "Forward the email received at an address",
  args: ["<address>"],
  options: { to: { type: "string", short: "t", multiple: true }, "from-contains": { type: "string" }, "subject-contains": { type: "string" } },
  help: [
    ["-t, --to <address>", "Up to 5 addresses to forward to; repeat or separate with commas (required)"],
    ["--from-contains <text>", "Only email whose sender contains this, such as @stripe.com"],
    ["--subject-contains <text>", "Only email whose subject contains this"],
  ],
  notes: `<address> is on one of your inbound domains; *@reply.acme.com takes every address there without a rule of its own.

Example:
  postilon forwarding add billing@reply.acme.com --to finance@acme.com --from-contains @stripe.com`,
  async run(ctx, { values, positionals: [recipient] }) {
    const to = listOf(values, "to");
    if (!to) throw new UsageError("--to is required.");
    const from = str(values, "from-contains");
    const subject = str(values, "subject-contains");
    const r = await ctx.client().forwardingRules.create({
      recipient: recipient!,
      forward_to: to,
      ...(from !== undefined && { from_contains: from }),
      ...(subject !== undefined && { subject_contains: subject }),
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
