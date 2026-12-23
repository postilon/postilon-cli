import type { CheckEmailParams, EmailStatus, EmailThrottle } from "@postilon/node";
import { content, int, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, table, truncate, when } from "../format.js";

const list: Command = {
  summary: "List sent emails, newest first",
  options: {
    ...pageOptions,
    status: { type: "string" },
    search: { type: "string", short: "q" },
    source: { type: "string" },
    stream: { type: "string" },
    tag: { type: "string" },
    template: { type: "string" },
    days: { type: "string" },
  },
  help: [
    ["--status <status>", "Only this status, such as bounced"],
    ["-q, --search <text>", "Search the subject, ID, sender and recipients"],
    ["--source <source>", "api or smtp"],
    ["--stream <name>", "Only emails sent in this stream"],
    ["--tag <name:value>", "Only emails with this tag, such as category:receipt, or a name for all its values"],
    ["--template <id>", "Only emails sent with this template (tmpl_…)"],
    ["--days <n>", "Only the last n days"],
    ...pageHelp,
  ],
  async run(ctx, { values }) {
    const source = str(values, "source");
    if (source !== undefined && source !== "api" && source !== "smtp") throw new UsageError("--source takes api or smtp.");
    const paging = page(values);
    const emails = await ctx.client().emails.list({
      ...paging,
      status: str(values, "status") as EmailStatus | undefined,
      q: str(values, "search"),
      source,
      stream: str(values, "stream"),
      tag: str(values, "tag"),
      template_id: str(values, "template"),
      days: int(values, "days"),
    });
    ctx.print(emails, () =>
      listTable(emails, paging.offset ?? 0, "emails", ["ID", "STATUS", "TO", "SUBJECT", "CREATED"], (e) => [
        e.id,
        e.status,
        truncate(e.to.join(", "), 32),
        truncate(e.subject ?? ""),
        when(e.created_at),
      ]),
    );
  },
};

/** `low-stock, 2 per 1 day`. */
const throttleText = (t: EmailThrottle) => `${t.key}, ${t.limit ?? 1} per ${t.window}`;

const get: Command = {
  summary: "Show an email and its events",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const e = await ctx.client().emails.get(id!);
    ctx.print(e, () => {
      let text = details([
        ["ID", e.id],
        ["Status", e.status],
        ["Environment", e.environment],
        ["From", e.from],
        ["To", e.to.join(", ")],
        ["Cc", e.cc?.join(", ")],
        ["Bcc", e.bcc?.join(", ")],
        ["Reply-To", e.reply_to],
        ["Subject", e.subject],
        ["Template", e.template_id],
        ["Language", e.language],
        ["Topic", e.topic_id],
        ["Throttle", e.throttle && throttleText(e.throttle)],
        ["Digest", e.digest && `${e.digest.key}, over ${e.digest.window}: ${e.digest.count} email${e.digest.count === 1 ? "" : "s"} in one`],
        ["Tags", e.tags?.map((t) => `${t.name}=${t.value}`).join(", ")],
        ["Credits", e.credits_used],
        ["Created", when(e.created_at)],
        ["Scheduled", when(e.scheduled_at)],
        ["Expires", when(e.expires_at)],
        ["Sent", when(e.sent_at)],
        ["Delivered", when(e.delivered_at)],
      ]);
      if (e.events?.length) {
        text += "\n\n" + table(["TIME", "EVENT", "RECIPIENT"], e.events.map((ev) => [when(ev.occurred_at), ev.event_type, ev.recipient]));
      }
      return text;
    });
  },
};

const reschedule: Command = {
  summary: "Move a scheduled email to another time",
  args: ["<id>", "<time>"],
  notes: `<time> is in the future: an RFC 3339 time such as 2026-11-02T09:00:00Z, or a phrase such as "in 2 hours". Only an email that is still scheduled can be moved.`,
  async run(ctx, { positionals: [id, at] }) {
    const e = await ctx.client().emails.update(id!, { scheduled_at: at! });
    ctx.print(e, () => `Rescheduled ${e.id} for ${when(e.scheduled_at)} UTC.`);
  },
};

const cancel: Command = {
  summary: "Cancel a queued or scheduled email",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const e = await ctx.client().emails.cancel(id!);
    ctx.print(e, () => `Canceled ${e.id}.`);
  },
};

const check: Command = {
  summary: "Check an email's content before sending it",
  options: {
    from: { type: "string", short: "f" },
    subject: { type: "string", short: "s" },
    html: { type: "string" },
    "html-file": { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
  },
  help: [
    ["-f, --from <address>", "Also check the sender and its domain"],
    ["-s, --subject <text>", "Subject"],
    ["--html <html>", "HTML body"],
    ["--html-file <path>", "HTML body from a file (- for standard input)"],
    ["--text <text>", "Plain-text body"],
    ["--text-file <path>", "Plain-text body from a file (- for standard input)"],
  ],
  notes: "Looks for broken links and images, missing parts and what hurts delivery. Nothing is sent. Placeholders may stay in.\nExits with 1 when it finds an error, so CI can stop on it; a warning does not count.",
  async run(ctx, { values }) {
    const params: CheckEmailParams = {};
    const from = str(values, "from");
    const subject = str(values, "subject");
    const html = await content(ctx, values, "html");
    const text = await content(ctx, values, "text");
    if (from !== undefined) params.from = from;
    if (subject !== undefined) params.subject = subject;
    if (html !== undefined) params.html = html;
    if (text !== undefined) params.text = text;
    if (Object.keys(params).length === 0) throw new UsageError("Pass --html, --text, --subject or --from, or a file.");
    const res = await ctx.client().emails.check(params);
    ctx.print(res, () =>
      res.issues.length ? table(["SEVERITY", "CODE", "ISSUE"], res.issues.map((i) => [i.severity, i.code, i.message])) : "No issues found.",
    );
    if (!res.passed) throw new Error("The email has errors.");
  },
};

export const emails: Group = {
  summary: "List, show, check, reschedule and cancel emails",
  commands: { list, get, check, reschedule, cancel },
};
