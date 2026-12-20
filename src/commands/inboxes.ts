import type { InboxFolder, ReplyInboxEmailParams } from "@postilon/node";
import { content, list as listOf, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, truncate, when } from "../format.js";

const FOLDERS = ["inbox", "sent", "archive", "spam", "trash"];

const list: Command = {
  summary: "List inboxes",
  async run(ctx) {
    const inboxes = await ctx.client().inboxes.list();
    ctx.print(inboxes, () =>
      listTable(inboxes, 0, "inboxes", ["ID", "ADDRESS", "NAME", "UNREAD", "LAST RECEIVED"], (i) => [
        i.id,
        i.receiving ? i.email_address : `${i.email_address} (not receiving)`,
        truncate(i.name, 32),
        String(i.unread),
        when(i.last_received) || "-",
      ]),
    );
  },
};

const create: Command = {
  summary: "Create an inbox on one of your inbound domains",
  args: ["<address>"],
  options: { name: { type: "string" }, "from-name": { type: "string" } },
  help: [
    ["--name <name>", "Your name for the inbox (default: the address)"],
    ["--from-name <name>", "The name recipients see on email it sends"],
  ],
  notes: `Example:
  postilon inboxes create support@in.acme.com --from-name "Acme Support"`,
  async run(ctx, { values, positionals: [address] }) {
    const name = str(values, "name");
    const fromName = str(values, "from-name");
    const i = await ctx.client().inboxes.create({
      email_address: address!,
      ...(name !== undefined && { name }),
      ...(fromName !== undefined && { from_name: fromName }),
    });
    ctx.print(i, () => `Created the inbox ${i.email_address} (${i.id}).`);
  },
};

const remove: Command = {
  summary: "Delete an inbox with its threads and labels",
  args: ["<inbox>"],
  notes: "<inbox> is an address or an ID. Its messages stay under `postilon inbound` and `postilon emails`.",
  async run(ctx, { positionals: [inbox] }) {
    const res = await ctx.client().inboxes.delete(inbox!);
    ctx.print(res, () => `Deleted the inbox ${inbox}.`);
  },
};

const threads: Command = {
  summary: "List an inbox's threads, most recently active first",
  args: ["<inbox>"],
  options: { ...pageOptions, folder: { type: "string", multiple: true }, unread: { type: "boolean" }, search: { type: "string", short: "q" } },
  help: [
    ["--folder <name>", "inbox (default), sent, archive, spam or trash; repeat or separate with commas"],
    ["--unread", "Only unread threads"],
    ["-q, --search <text>", "Search the subject, the addresses and the text"],
    ...pageHelp,
  ],
  async run(ctx, { values, positionals: [inbox] }) {
    const folders = listOf(values, "folder");
    const wrong = folders?.find((f) => !FOLDERS.includes(f));
    if (wrong) throw new UsageError(`--folder takes ${FOLDERS.join(", ")}, not "${wrong}".`);
    const paging = page(values);
    const client = ctx.client();
    const query = str(values, "search");
    const params = { ...paging, folders: folders as InboxFolder[] | undefined, ...(values.unread && { read: false }) };
    const list = query !== undefined ? await client.inboxes.searchThreads(inbox!, { ...params, query }) : await client.inboxes.listThreads(inbox!, params);
    ctx.print(list, () =>
      listTable(list, paging.offset ?? 0, "threads", ["ID", "FROM", "SUBJECT", "MESSAGES", "UNREAD", "RECEIVED"], (t) => [
        t.id,
        truncate(t.from, 32),
        truncate(t.subject),
        String(t.email_count),
        String(t.unread_count),
        when(t.received_at),
      ]),
    );
  },
};

const thread: Command = {
  summary: "Show a thread and its messages",
  args: ["<inbox>", "<thread-id>"],
  async run(ctx, { positionals: [inbox, threadId] }) {
    const client = ctx.client();
    const [t, messages] = await Promise.all([client.inboxes.getThread(inbox!, threadId!), client.inboxes.listThreadEmails(inbox!, threadId!)]);
    ctx.print({ ...t, emails: messages.data }, () => {
      let text = details([
        ["ID", t.id],
        ["Subject", t.subject],
        ["Folder", t.folder],
        ["Labels", t.labels.map((l) => l.name).join(", ")],
        ["Messages", t.email_count],
      ]);
      for (const m of messages.data) {
        text +=
          "\n\n" +
          details([
            ["ID", m.id],
            ["From", m.from],
            ["To", m.to.join(", ")],
            ["Cc", m.cc.join(", ")],
            [m.direction === "inbound" ? "Received" : "Sent", when(m.received_at)],
            ["Status", m.status],
            ["Attachments", m.attachments.map((a) => a.filename).join(", ")],
          ]);
        const body = m.text.trimEnd();
        if (body) text += "\n\n" + body;
      }
      return text;
    });
  },
};

const reply: Command = {
  summary: "Reply in a thread",
  args: ["<inbox>", "<thread-id>"],
  options: {
    text: { type: "string" },
    "text-file": { type: "string" },
    html: { type: "string" },
    "html-file": { type: "string" },
    cc: { type: "string", multiple: true },
    bcc: { type: "string", multiple: true },
    "reply-all": { type: "boolean" },
    email: { type: "string" },
    "idempotency-key": { type: "string" },
  },
  help: [
    ["--text <text>", "Plain-text body"],
    ["--text-file <path>", "Plain-text body from a file (- for standard input)"],
    ["--html <html>", "HTML body"],
    ["--html-file <path>", "HTML body from a file (- for standard input)"],
    ["--cc <address>", "Cc recipient; repeat or separate with commas"],
    ["--bcc <address>", "Bcc recipient, the same way"],
    ["--reply-all", "Also copy the message's other recipients"],
    ["--email <id>", "The message to answer (default: the latest one received)"],
    ["--idempotency-key <key>", "Send at most once for this key"],
  ],
  notes: `Replies need a live key. Example:
  postilon inboxes reply support@in.acme.com thr_… --text "Thanks, we're on it."`,
  async run(ctx, { values, positionals: [inbox, threadId] }) {
    const params: ReplyInboxEmailParams = {};
    const text = await content(ctx, values, "text");
    const html = await content(ctx, values, "html");
    if (text === undefined && html === undefined) throw new UsageError("Pass --text or --html.");
    if (text !== undefined) params.text = text;
    if (html !== undefined) params.html = html;
    const cc = listOf(values, "cc");
    const bcc = listOf(values, "bcc");
    if (cc) params.cc = cc;
    if (bcc) params.bcc = bcc;
    if (values["reply-all"]) params.reply_all = true;

    const client = ctx.client();
    let emailId = str(values, "email");
    if (emailId === undefined) {
      const messages = (await client.inboxes.listThreadEmails(inbox!, threadId!)).data;
      const latest = messages.filter((m) => m.direction === "inbound").at(-1) ?? messages.at(-1);
      if (!latest) throw new Error(`${threadId} has no messages.`);
      emailId = latest.id;
    }
    const idempotencyKey = str(values, "idempotency-key");
    const sent = await client.inboxes.reply(inbox!, threadId!, emailId, params, idempotencyKey ? { idempotencyKey } : {});
    ctx.print(sent, () => `Queued ${sent.id} to ${sent.to.join(", ")} in ${sent.thread_id}.`);
  },
};

export const inboxes: Group = {
  summary: "Read and answer email in inboxes on your inbound domains",
  commands: { list, create, remove, threads, thread, reply },
};
