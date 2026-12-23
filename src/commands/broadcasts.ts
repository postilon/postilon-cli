import type { Broadcast, CreateBroadcastParams, EmailStatus } from "@postilon/node";
import { content, list as listOf, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, number, table, truncate, when } from "../format.js";

const REASONS: Record<string, string> = {
  card_required: "no card on file; save one under Settings → Billing",
  contacts_over_limit: "more contacts than the plan allows",
  marketing_limit_reached: "the plan's broadcast emails for this month are used up",
};

/** `draft`, or `draft (not sent: card_required)` for a scheduled broadcast that went back to draft. */
function status(b: Broadcast): string {
  return b.status_reason ? `${b.status} (not sent: ${b.status_reason})` : b.status;
}

function broadcastDetails(b: Broadcast): string {
  let text = details([
    ["ID", b.id],
    ["Name", b.name],
    ["Status", status(b)],
    ["Not sent", b.status_reason ? `${REASONS[b.status_reason] ?? b.status_reason}. Fix it, then send again.` : undefined],
    ["From", b.from],
    ["Reply-To", b.reply_to],
    ["Subject", b.subject],
    ["Preview text", b.preview_text],
    ["Segment", b.segment_id],
    ["Topic", b.topic_id],
    ["Recipients", b.recipients ? number(b.recipients) : undefined],
    ["Scheduled", when(b.scheduled_at)],
    ["Sent", when(b.sent_at)],
    ["Created", when(b.created_at)],
    ["Updated", when(b.updated_at)],
  ]);
  if (b.stats) {
    const s = b.stats;
    text +=
      "\n\n" +
      table(
        ["DELIVERED", "OPENED", "CLICKED", "BOUNCED", "COMPLAINED", "UNSUBSCRIBED", "FAILED", "CANCELED"],
        [[s.delivered, s.opened, s.clicked, s.bounced, s.complained, s.unsubscribed, s.failed, s.canceled].map(number)],
      );
    // machine_opened is newer than the @postilon/node this depends on.
    const automatic = (s as { machine_opened?: number }).machine_opened;
    if (automatic) {
      text += `\n\n${number(automatic)} of the ${number(s.opened)} opened were only loaded by the email app, such as Apple Mail, and may not have been read.`;
    }
  }
  return text;
}

/** What `create` and `send` say once the broadcast is on its way. */
function sentLine(b: Broadcast): string {
  if (b.status === "scheduled") return `Scheduled ${b.id} for ${when(b.scheduled_at)} UTC.`;
  if (b.status === "draft") return `Saved ${b.id} as a draft. Send it with: postilon broadcasts send ${b.id}`;
  return `Sending ${b.id}: ${status(b)}.`;
}

const list: Command = {
  summary: "List broadcasts",
  options: pageOptions,
  help: pageHelp,
  async run(ctx, { values }) {
    const paging = page(values);
    const broadcasts = await ctx.client().broadcasts.list(paging);
    ctx.print(broadcasts, () =>
      listTable(broadcasts, paging.offset ?? 0, "broadcasts", ["ID", "NAME", "STATUS", "RECIPIENTS", "SENT", "CREATED"], (b) => [
        b.id,
        truncate(b.name, 32),
        status(b),
        b.recipients ? number(b.recipients) : "-",
        when(b.sent_at ?? b.scheduled_at) || "-",
        when(b.created_at),
      ]),
    );
  },
};

const get: Command = {
  summary: "Show a broadcast and its stats",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const b = await ctx.client().broadcasts.get(id!);
    ctx.print(b, () => broadcastDetails(b));
  },
};

const create: Command = {
  summary: "Create a broadcast, and send it with --send or --at",
  options: {
    name: { type: "string" },
    from: { type: "string", short: "f" },
    "reply-to": { type: "string" },
    subject: { type: "string", short: "s" },
    "preview-text": { type: "string" },
    segment: { type: "string" },
    topic: { type: "string" },
    html: { type: "string" },
    "html-file": { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
    send: { type: "boolean" },
    at: { type: "string" },
  },
  help: [
    ["--name <name>", "Your name for the broadcast"],
    ["-f, --from <address>", 'Sender on a verified domain, such as "Acme <news@acme.com>"'],
    ["--reply-to <address>", "Reply-To address"],
    ["-s, --subject <text>", "Subject"],
    ["--preview-text <text>", "The line inboxes show after the subject"],
    ["--segment <id>", "The segment to send to (required to send)"],
    ["--topic <id>", "Only contacts subscribed to this topic get it"],
    ["--html <html>", "HTML body; it must link to {{ unsubscribe_url }}"],
    ["--html-file <path>", "HTML body from a file (- for standard input)"],
    ["--text <text>", "Plain-text body"],
    ["--text-file <path>", "Plain-text body from a file (- for standard input)"],
    ["--send", "Send it now instead of saving a draft"],
    ["--at <time>", 'Send it at an RFC 3339 time up to 30 days ahead, such as 2026-12-24T09:00:00Z, or "in 1 hour"'],
  ],
  notes: `Without --send or --at, the broadcast is saved as a draft. Example:
  postilon broadcasts create --name "December news" -f "Acme <news@acme.com>" -s "What's new" \\
    --segment seg_… --html-file news.html --at 2026-12-24T09:00:00Z`,
  async run(ctx, { values }) {
    const params: CreateBroadcastParams = {};
    const fields = [
      ["name", "name"],
      ["from", "from"],
      ["reply-to", "reply_to"],
      ["subject", "subject"],
      ["preview-text", "preview_text"],
      ["segment", "segment_id"],
      ["topic", "topic_id"],
    ] as const;
    for (const [option, field] of fields) {
      const v = str(values, option);
      if (v !== undefined) params[field] = v;
    }
    const html = await content(ctx, values, "html");
    const text = await content(ctx, values, "text");
    if (html !== undefined) params.html = html;
    if (text !== undefined) params.text = text;
    const at = str(values, "at");
    if (values.send || at !== undefined) params.send = true;
    if (at !== undefined) params.scheduled_at = at;
    const b = await ctx.client().broadcasts.create(params);
    ctx.print(b, () => sentLine(b));
  },
};

const send: Command = {
  summary: "Send a draft broadcast now or later",
  args: ["<id>"],
  options: { at: { type: "string" } },
  help: [["--at <time>", 'Send at an RFC 3339 time up to 30 days ahead, such as 2026-12-24T09:00:00Z, or "in 1 hour"']],
  async run(ctx, { values, positionals: [id] }) {
    const at = str(values, "at");
    const b = await ctx.client().broadcasts.send(id!, at !== undefined ? { scheduled_at: at } : {});
    ctx.print(b, () => sentLine(b));
  },
};

const test: Command = {
  summary: "Send a test of a broadcast",
  args: ["<id>"],
  options: { to: { type: "string", short: "t", multiple: true } },
  help: [["-t, --to <address>", "Up to 5 recipients; repeat or separate with commas (required)"]],
  notes: "The test's subject starts with [Test].",
  async run(ctx, { values, positionals: [id] }) {
    const to = listOf(values, "to");
    if (!to) throw new UsageError("--to is required.");
    const res = await ctx.client().broadcasts.test(id!, { to });
    ctx.print(res, () => `Sent ${res.sent} test${res.sent === 1 ? "" : "s"}: ${res.email_ids.join(", ")}.`);
  },
};

const cancel: Command = {
  summary: "Cancel a scheduled broadcast, or a sending one's queued emails",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const res = await ctx.client().broadcasts.cancel(id!);
    ctx.print(res, () => `Canceled ${res.broadcast.id}${res.canceled_emails ? `: stopped ${number(res.canceled_emails)} queued emails` : ""}.`);
  },
};

const recipients: Command = {
  summary: "List a broadcast's emails and their status",
  args: ["<id>"],
  options: { ...pageOptions, status: { type: "string" } },
  help: [["--status <status>", "Only this status, such as bounced"], ...pageHelp],
  async run(ctx, { values, positionals: [id] }) {
    const paging = page(values);
    const list = await ctx.client().broadcasts.listRecipients(id!, { ...paging, status: str(values, "status") as EmailStatus | undefined });
    ctx.print(list, () =>
      listTable(list, paging.offset ?? 0, "recipients", ["EMAIL ID", "TO", "STATUS", "SENT"], (r) => [r.email_id, r.to, r.status, when(r.sent_at)]),
    );
  },
};

export const broadcasts: Group = {
  summary: "Create, send and follow broadcasts to a segment",
  commands: { list, get, create, send, test, cancel, recipients },
};
