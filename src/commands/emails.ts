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
    from: { type: "string" },
    to: { type: "string" },
  },
  help: [
    ["--status <status>", "Only this status, such as bounced"],
    ["-q, --search <text>", "Search the subject, ID, sender and recipients"],
    ["--source <source>", "api or smtp"],
    ["--stream <name>", "Only emails sent in this stream"],
    ["--tag <name:value>", "Only emails with this tag, such as category:receipt, or a name for all its values"],
    ["--template <id>", "Only emails sent with this template (tmpl_…)"],
    ["--days <n>", "Only the last n days"],
    ["--from <date>", "Only from this day on, as YYYY-MM-DD in your time zone"],
    ["--to <date>", "Only up to this day, included"],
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
      ...((values.from !== undefined || values.to !== undefined) && {
        from: str(values, "from"),
        to: str(values, "to"),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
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

const events: Command = {
  summary: "List the events of all emails, oldest first",
  options: { after: { type: "string" }, type: { type: "string" }, since: { type: "string" }, limit: { type: "string" } },
  help: [
    ["--after <cursor>", "Go on after an earlier page: its next_cursor"],
    ["--type <types>", "Only these types, such as email.delivered,email.bounced"],
    ["--since <time>", "Only events at this time (RFC 3339) or later"],
    ["--limit <n>", "Events per page (default 100, at most 1000)"],
  ],
  notes: "For copying events into a warehouse: with --json, keep next_cursor and pass it as --after next time.\nAn event is listed about a minute after it was recorded.",
  async run(ctx, { values }) {
    const res = await ctx.client().emails.listEvents({
      after: str(values, "after"),
      type: str(values, "type"),
      since: str(values, "since"),
      limit: int(values, "limit"),
    });
    ctx.print(res, () => {
      if (res.data.length === 0) return "No events.";
      const text = table(["TIME", "EVENT", "RECIPIENT", "EMAIL"], res.data.map((e) => [when(e.created_at), e.type, e.data.recipient, e.data.email_id]));
      return res.has_more ? `${text}\n\nNext page: --after ${res.next_cursor}` : text;
    });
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

const share: Command = {
  summary: "Make a link that shows an email to anyone for 48 hours",
  args: ["<id>"],
  notes: "The link cannot be taken back, so do not share an email with a password reset link or a code in it.",
  async run(ctx, { positionals: [id] }) {
    const s = await ctx.client().emails.share(id!);
    ctx.print(s, () => `${s.url}\n\nAnyone with the link can see the email until ${when(s.expires_at)} UTC.`);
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

const validate: Command = {
  summary: "Tell whether mail to addresses is likely to arrive",
  args: ["<email>..."],
  notes: "Up to 100 addresses at once. Nothing is sent. An address costs 40 credits and needs a paid plan; with a test key it is free and simulated.\nExits with 1 when an address is undeliverable.",
  async run(ctx, { positionals: emails }) {
    if (emails.length > 1) {
      const res = await ctx.client().emails.validateBatch(emails);
      ctx.print(res, () => `${table(["ADDRESS", "RESULT", "REASON"], res.data.map((v) => [v.email, v.result, v.reason ?? "-"]))}\n\nCredits used: ${res.credits_used}`);
      const bad = res.data.filter((v) => v.result === "undeliverable").length;
      if (bad) throw new Error(`${bad} of ${res.data.length} addresses ${bad === 1 ? "is" : "are"} undeliverable.`);
      return;
    }
    const v = await ctx.client().emails.validate(emails[0]!);
    ctx.print(v, () => details([["Address", v.email], ["Result", v.result], ["Reason", v.reason], ["Credits used", v.credits_used]]));
    if (v.result === "undeliverable") throw new Error("The address is undeliverable.");
  },
};

export const emails: Group = {
  summary: "List, show, check, reschedule and cancel emails, list their events, and validate addresses",
  commands: { list, get, events, check, validate, reschedule, cancel, share },
};
