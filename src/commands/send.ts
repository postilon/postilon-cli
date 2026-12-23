import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import type { SendEmailParams } from "@postilon/node";
import { content, int, jsonPairs, list, onOff, pairs, str } from "../args.js";
import { UsageError, type Command, type Values } from "../context.js";
import { when } from "../format.js";

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".ics": "text/calendar",
  ".json": "application/json",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** `--digest "comments=30 minutes"`: a key and a time window. */
function keyWindow(values: Values, name: string): { key: string; window: string } | undefined {
  const v = str(values, name);
  if (v === undefined) return undefined;
  const at = v.lastIndexOf("=");
  const key = v.slice(0, Math.max(at, 0)).trim();
  const window = v.slice(at + 1).trim();
  if (!key || !window) throw new UsageError(`--${name} takes key=window, such as "comments=30 minutes", not "${v}".`);
  return { key, window };
}

export const send: Command = {
  summary: "Send an email",
  options: {
    from: { type: "string", short: "f" },
    to: { type: "string", short: "t", multiple: true },
    cc: { type: "string", multiple: true },
    bcc: { type: "string", multiple: true },
    subject: { type: "string", short: "s" },
    text: { type: "string" },
    "text-file": { type: "string" },
    html: { type: "string" },
    "html-file": { type: "string" },
    "reply-to": { type: "string", multiple: true },
    template: { type: "string" },
    var: { type: "string", multiple: true },
    "var-json": { type: "string", multiple: true },
    tag: { type: "string", multiple: true },
    header: { type: "string", multiple: true },
    attach: { type: "string", multiple: true },
    schedule: { type: "string" },
    expires: { type: "string" },
    digest: { type: "string" },
    throttle: { type: "string" },
    "throttle-limit": { type: "string" },
    language: { type: "string" },
    topic: { type: "string" },
    "track-opens": { type: "string" },
    "track-clicks": { type: "string" },
    "no-store-content": { type: "boolean" },
    stream: { type: "string" },
    "idempotency-key": { type: "string" },
  },
  help: [
    ["-f, --from <address>", 'Sender, such as "Acme <hello@acme.com>" (required)'],
    ["-t, --to <address>", "Recipient; repeat it or separate with commas (required)"],
    ["--cc <address>", "Cc recipient, the same way"],
    ["--bcc <address>", "Bcc recipient, the same way"],
    ["-s, --subject <text>", "Subject (required unless --template)"],
    ["--text <text>", "Plain-text body"],
    ["--text-file <path>", "Plain-text body from a file (- for standard input)"],
    ["--html <html>", "HTML body"],
    ["--html-file <path>", "HTML body from a file (- for standard input)"],
    ["--reply-to <address>", "Reply-To address; repeat for more"],
    ["--template <id>", "Template to render: its ID (tmpl_…) or alias"],
    ["--var <name=value>", "Template variable; repeat for more"],
    ["--var-json <name=json>", "Template variable as JSON, such as a list for {{#each}}; repeat for more"],
    ["--tag <name=value>", "Tag; repeat for more"],
    ['--header <"Name: value">', "Extra header; repeat for more"],
    ["--attach <path>", "Attach a file; repeat for more"],
    ["--schedule <time>", 'Send later: an RFC 3339 time such as 2026-11-01T09:00:00Z, or "in 1 hour"'],
    ["--expires <time>", 'Do not send it after this time, such as "in 10 minutes" for a sign-in code'],
    ["--digest <key=window>", 'Collect emails of this kind to the person into one, such as "comments=30 minutes"'],
    ["--throttle <key=window>", 'Send the person one email of this kind in the window, such as "low-stock=1 day"'],
    ["--throttle-limit <n>", "With --throttle: this many instead of one"],
    ["--language <code>", "The template's translation to use, such as id or pt-BR"],
    ["--topic <id>", "Only to people who receive this topic"],
    ["--track-opens <on|off>", "Instead of the domain's setting"],
    ["--track-clicks <on|off>", "Instead of the domain's setting"],
    ["--no-store-content", "Delete the content right after sending instead of after 30 days"],
    ["--stream <name>", "Send in this stream (default: the key's stream, else transactional)"],
    ["--idempotency-key <key>", "Send at most once for this key"],
  ],
  notes: `Example:
  postilon send -f hello@acme.com -t jane@example.com -s "Hi" --text "Hello"`,
  async run(ctx, { values }) {
    const from = str(values, "from");
    const to = list(values, "to");
    if (!from) throw new UsageError("--from is required.");
    if (!to) throw new UsageError("--to is required.");

    const params: SendEmailParams = { from, to: to.length === 1 ? to[0]! : to };
    const cc = list(values, "cc");
    const bcc = list(values, "bcc");
    if (cc) params.cc = cc;
    if (bcc) params.bcc = bcc;
    const subject = str(values, "subject");
    if (subject !== undefined) params.subject = subject;
    const text = await content(ctx, values, "text");
    const html = await content(ctx, values, "html");
    if (text !== undefined) params.text = text;
    if (html !== undefined) params.html = html;
    // Joined as one Reply-To value, which the API reads as a list of addresses.
    const replyTo = values["reply-to"];
    if (Array.isArray(replyTo) && replyTo.length) params.reply_to = replyTo.join(", ");
    const template = str(values, "template");
    if (template) params.template_id = template;
    const vars: [string, unknown][] = [...pairs(values, "var", "="), ...jsonPairs(values, "var-json")];
    if (vars.length) params.variables = Object.fromEntries(vars);
    const tags = pairs(values, "tag", "=");
    if (tags.length) params.tags = tags.map(([name, value]) => ({ name, value }));
    const headers = pairs(values, "header", ":");
    if (headers.length) params.headers = Object.fromEntries(headers);
    const attach = list(values, "attach");
    if (attach) {
      params.attachments = await Promise.all(
        attach.map(async (path) => ({
          filename: basename(path),
          content_type: CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
          content: (await readFile(resolve(ctx.io.cwd, path))).toString("base64"),
        })),
      );
    }
    const schedule = str(values, "schedule");
    if (schedule) params.scheduled_at = schedule;
    const expires = str(values, "expires");
    if (expires) params.expires_at = expires;
    const digest = keyWindow(values, "digest");
    if (digest) params.digest = digest;
    const throttle = keyWindow(values, "throttle");
    const limit = int(values, "throttle-limit");
    if (limit !== undefined && !throttle) throw new UsageError("--throttle-limit needs --throttle.");
    if (throttle) params.throttle = { ...throttle, ...(limit !== undefined && { limit }) };
    const language = str(values, "language");
    if (language) params.language = language;
    const topic = str(values, "topic");
    if (topic) params.topic_id = topic;
    const opens = onOff(values, "track-opens");
    const clicks = onOff(values, "track-clicks");
    if (opens !== undefined) params.open_tracking = opens;
    if (clicks !== undefined) params.click_tracking = clicks;
    if (values["no-store-content"]) params.store_content = false;
    const stream = str(values, "stream");
    if (stream) params.stream = stream;

    const idempotencyKey = str(values, "idempotency-key");
    const sent = await ctx.client().emails.send(params, idempotencyKey ? { idempotencyKey } : {});
    ctx.print(sent, () =>
      sent.status === "scheduled"
        ? `Scheduled ${sent.id} for ${when(sent.scheduled_at)} UTC (${sent.environment}).`
        : `Queued ${sent.id} to ${sent.to.join(", ")} (${sent.environment}).`,
    );
  },
};
