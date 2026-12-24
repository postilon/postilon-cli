import type { Form, UpdateFormParams } from "@postilon/node";
import { content, jsonObject, list as listOf, onOff, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Context, type Group, type Values } from "../context.js";
import { details, listTable, number, truncate, when } from "../format.js";

function formDetails(f: Form): string {
  return details([
    ["ID", f.id],
    ["Name", f.name],
    ["Status", f.status],
    ["Page", f.url],
    ["Domain", f.domain],
    ["Title", f.title],
    ["Fields", f.fields.map((x) => (x.required ? `${x.key} (required)` : x.key)).join(", ")],
    ["Segments", f.segment_ids.join(", ")],
    ["Topics", f.topic_ids.join(", ")],
    ["Confirmation from", f.double_opt_in ? f.confirmation?.from : undefined],
    ["Double opt-in", f.double_opt_in ? "on" : "off"],
    ["Address check", f.check_addresses ? "on" : "off"],
    ["Captcha", f.turnstile?.site_key ? "on" : "off"],
    ["Signups", number(f.signups)],
    ["Not confirmed yet", number(f.pending)],
    ["Created", when(f.created_at)],
    ["Updated", when(f.updated_at)],
  ]);
}

const list: Command = {
  summary: "List signup forms",
  async run(ctx) {
    const forms = await ctx.client().forms.list();
    ctx.print(forms, () =>
      listTable(forms, 0, "forms", ["ID", "NAME", "STATUS", "SIGNUPS", "PAGE"], (f) => [f.id, truncate(f.name, 32), f.status, number(f.signups), f.url]),
    );
  },
};

const get: Command = {
  summary: "Show a signup form",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const f = await ctx.client().forms.get(id!);
    ctx.print(f, () => formDetails(f));
  },
};

const formOptions: Command["options"] = {
  name: { type: "string" },
  title: { type: "string" },
  description: { type: "string" },
  field: { type: "string", multiple: true },
  require: { type: "string", multiple: true },
  segment: { type: "string", multiple: true },
  topic: { type: "string", multiple: true },
  button: { type: "string" },
  "success-message": { type: "string" },
  "redirect-url": { type: "string" },
  "double-opt-in": { type: "string" },
  "confirm-from": { type: "string" },
  "confirm-subject": { type: "string" },
  "check-addresses": { type: "string" },
  "turnstile-site-key": { type: "string" },
  "turnstile-secret-key-file": { type: "string" },
  domain: { type: "string" },
  "page-file": { type: "string" },
};
const formHelp: [string, string][] = [
  ["--name <name>", "Your name for the form"],
  ["--title <text>", "The page's heading"],
  ["--description <text>", "The text under the heading"],
  ["--field <key[=label]>", "Also ask for first_name, last_name or a contact property; repeat for more, in order"],
  ["--require <key>", "Make a --field required; repeat or separate with commas"],
  ["--segment <id>", "Add people to this segment; repeat or separate with commas"],
  ["--topic <id>", "Subscribe people to this topic; repeat or separate with commas"],
  ["--button <label>", "The button's label"],
  ["--success-message <text>", "Shown after signing up, or after confirming"],
  ["--redirect-url <url>", "Where people go instead of the success message"],
  ["--double-opt-in <on|off>", "Whether people confirm from an email first (default on)"],
  ["--confirm-from <address>", "Sender of that email, on a verified domain; needed with double opt-in"],
  ["--confirm-subject <text>", "That email's subject"],
  ["--check-addresses <on|off>", "Refuse temporary addresses and domains without email (default on)"],
  ["--turnstile-site-key <key>", "Captcha: your Cloudflare Turnstile widget's site key; \"\" turns it off"],
  ["--turnstile-secret-key-file <file>", "File with the widget's secret key; - reads standard input"],
  ["--domain <domain>", "Show the form on this domain's tracking subdomain; \"\" for Postilon's address"],
  ["--page-file <file>", "JSON file with the landing page: image_url, sections, links and more; - reads standard input"],
];

async function formParams(ctx: Context, values: Values): Promise<UpdateFormParams> {
  const params: UpdateFormParams = {};
  const texts = [
    ["name", "name"],
    ["title", "title"],
    ["description", "description"],
    ["button", "button_label"],
    ["success-message", "success_message"],
    ["redirect-url", "redirect_url"],
    ["domain", "domain"],
  ] as const;
  for (const [option, field] of texts) {
    const v = str(values, option);
    if (v !== undefined) params[field] = v;
  }
  const required = listOf(values, "require") ?? [];
  if (Array.isArray(values.field)) {
    params.fields = values.field.map((item) => {
      const [key, ...label] = String(item).split("=");
      return { key: key!.trim(), ...(label.length ? { label: label.join("=").trim() } : {}), required: required.includes(key!.trim()) };
    });
  }
  const unknown = required.find((key) => !params.fields?.some((f) => f.key === key));
  if (unknown !== undefined) throw new UsageError(`--require ${unknown} needs --field ${unknown}.`);
  const segments = listOf(values, "segment");
  const topics = listOf(values, "topic");
  if (segments) params.segment_ids = segments;
  if (topics) params.topic_ids = topics;
  const optIn = onOff(values, "double-opt-in");
  if (optIn !== undefined) params.double_opt_in = optIn;
  const check = onOff(values, "check-addresses");
  if (check !== undefined) params.check_addresses = check;
  const siteKey = str(values, "turnstile-site-key");
  const secretKey = (await content(ctx, values, "turnstile-secret-key"))?.trim();
  if (siteKey !== undefined || secretKey !== undefined) {
    params.turnstile = { ...(siteKey !== undefined ? { site_key: siteKey } : {}), ...(secretKey !== undefined ? { secret_key: secretKey } : {}) };
  }
  const landing = await content(ctx, values, "page");
  if (landing !== undefined) params.page = jsonObject({ "page-file": landing }, "page-file");
  const from = str(values, "confirm-from");
  const subject = str(values, "confirm-subject");
  if (from !== undefined || subject !== undefined) {
    params.confirmation = { ...(from !== undefined ? { from } : {}), ...(subject !== undefined ? { subject } : {}) };
  }
  return params;
}

const create: Command = {
  summary: "Create a signup form",
  options: formOptions,
  help: formHelp,
  notes: `The email address is always asked for. Example:
  postilon forms create --name Newsletter --title "Join our newsletter" --field first_name="First name" \\
    --segment seg_… --confirm-from "Acme <news@acme.com>"`,
  async run(ctx, { values }) {
    const params = await formParams(ctx, values);
    if (!params.name) throw new UsageError("--name is required.");
    const f = await ctx.client().forms.create({ ...params, name: params.name });
    ctx.print(f, () => `Created ${f.id}: ${f.url}`);
  },
};

const update: Command = {
  summary: "Change a signup form",
  args: ["<id>"],
  options: formOptions,
  help: formHelp,
  notes: "Options left out keep their value. --field, --segment and --topic replace the whole list, and so do sections and links in --page-file.",
  async run(ctx, { values, positionals: [id] }) {
    const params = await formParams(ctx, values);
    if (!Object.keys(params).length) throw new UsageError("Nothing to change: give at least one option.");
    const f = await ctx.client().forms.update(id!, params);
    ctx.print(f, () => `Updated ${f.id}.`);
  },
};

const submissions: Command = {
  summary: "List a form's signups, newest first",
  args: ["<id>"],
  options: { ...pageOptions, status: { type: "string" } },
  help: [["--status <status>", "pending (not confirmed yet) or confirmed"], ...pageHelp],
  async run(ctx, { values, positionals: [id] }) {
    const status = str(values, "status");
    if (status !== undefined && status !== "pending" && status !== "confirmed") throw new UsageError("--status takes pending or confirmed.");
    const paging = page(values);
    const signups = await ctx.client().forms.listSubmissions(id!, { ...paging, status });
    ctx.print(signups, () =>
      listTable(signups, paging.offset ?? 0, "signups", ["EMAIL", "STATUS", "CONTACT", "SIGNED UP", "CONFIRMED"], (s) => [
        s.email,
        s.status,
        s.contact_id ?? "-",
        when(s.submitted_at),
        when(s.confirmed_at) || "-",
      ]),
    );
  },
};

const turn = (status: Form["status"]): Command => ({
  summary: status === "active" ? "Let a paused form take signups again" : "Stop a form from taking signups",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const f = await ctx.client().forms.update(id!, { status });
    ctx.print(f, () => `${status === "active" ? "Resumed" : "Paused"} ${f.id}.`);
  },
});

export const forms: Group = {
  summary: "Create, change and follow signup forms",
  commands: { list, get, create, update, submissions, pause: turn("paused"), resume: turn("active") },
};
