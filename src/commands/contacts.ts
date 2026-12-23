import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Consent, Contact, CreateContactParams, PropertyValue, UpdateContactParams } from "@postilon/node";
import { list as listOf, page, pageHelp, pageOptions, pairs, str } from "../args.js";
import { UsageError, type Command, type Context, type Group, type Values } from "../context.js";
import { details, listTable, number, truncate, when } from "../format.js";

/**
 * `--property plan=pro`, typed as the property is defined (number, boolean or string).
 * An empty value is `null`, which removes the property from a contact.
 */
async function properties(ctx: Context, values: Values): Promise<Record<string, PropertyValue | null> | undefined> {
  const given = pairs(values, "property", "=");
  if (given.length === 0) return undefined;
  const types = new Map((await ctx.client().contactProperties.list()).data.map((p) => [p.key, p.type]));
  const out: Record<string, PropertyValue | null> = {};
  for (const [key, raw] of given) {
    const type = types.get(key);
    if (raw === "") out[key] = null;
    else if (type === "number") {
      const n = Number(raw);
      if (Number.isNaN(n)) throw new UsageError(`--property ${key} takes a number.`);
      out[key] = n;
    } else if (type === "boolean") {
      if (raw !== "true" && raw !== "false") throw new UsageError(`--property ${key} takes true or false.`);
      out[key] = raw === "true";
    } else out[key] = raw;
  }
  return out;
}

const segmentsOf = (values: Values) => listOf(values, "segment")?.map((id) => ({ id }));

/** `--consent-place`, `--consent-text` and `--consent-at`: how the person agreed. */
function consentOption(values: Values): Consent | undefined {
  const consent: Consent = {};
  const place = str(values, "consent-place");
  const text = str(values, "consent-text");
  const at = str(values, "consent-at");
  if (place !== undefined) consent.place = place;
  if (text !== undefined) consent.text = text;
  if (at !== undefined) consent.given_at = at;
  return Object.keys(consent).length ? consent : undefined;
}

function contactDetails(c: Contact): string {
  return details([
    ["ID", c.id],
    ["Email", c.email],
    ["Name", [c.first_name, c.last_name].filter(Boolean).join(" ")],
    ["Language", c.language],
    ["Unsubscribed", c.unsubscribed ? "yes" : "no"],
    [
      "Properties",
      Object.entries(c.properties ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join(", "),
    ],
    ["Created", when(c.created_at)],
    ["Updated", when(c.updated_at)],
  ]);
}

const nameOptions: Command["options"] = {
  "first-name": { type: "string" },
  "last-name": { type: "string" },
  language: { type: "string" },
  property: { type: "string", multiple: true },
  segment: { type: "string", multiple: true },
  "consent-place": { type: "string" },
  "consent-text": { type: "string" },
  "consent-at": { type: "string" },
};

const nameHelp: [string, string][] = [
  ["--first-name <name>", "First name"],
  ["--last-name <name>", "Last name"],
  ["--language <tag>", "The language it gets broadcasts and automations in, such as id or pt-BR"],
  ["--property <key=value>", "A contact property's value; repeat for more"],
  ["--segment <id>", "Add to this segment; repeat or separate with commas"],
  ["--consent-place <text>", "Where the person agreed, such as Checkout page"],
  ["--consent-text <text>", "The words they agreed to"],
  ["--consent-at <time>", "When they agreed, as an RFC 3339 time, if not now"],
];

const list: Command = {
  summary: "List contacts",
  options: { ...pageOptions, search: { type: "string", short: "q" }, segment: { type: "string" } },
  help: [["-q, --search <text>", "Search the address and names"], ["--segment <id>", "Only the contacts in this segment"], ...pageHelp],
  async run(ctx, { values }) {
    const paging = page(values);
    const contacts = await ctx.client().contacts.list({ ...paging, q: str(values, "search"), segment_id: str(values, "segment") });
    ctx.print(contacts, () =>
      listTable(contacts, paging.offset ?? 0, "contacts", ["ID", "EMAIL", "NAME", "SUBSCRIBED", "CREATED"], (c) => [
        c.id,
        c.email,
        [c.first_name, c.last_name].filter(Boolean).join(" "),
        c.unsubscribed ? "no" : "yes",
        when(c.created_at),
      ]),
    );
  },
};

const get: Command = {
  summary: "Show a contact",
  args: ["<contact>"],
  notes: "<contact> is an email address or an ID.",
  async run(ctx, { positionals: [contact] }) {
    const c = await ctx.client().contacts.get(contact!);
    ctx.print(c, () => contactDetails(c));
  },
};

const create: Command = {
  summary: "Add a contact",
  args: ["<email>"],
  options: { ...nameOptions, unsubscribed: { type: "boolean" } },
  help: [...nameHelp, ["--unsubscribed", "Add the contact unsubscribed from every broadcast"]],
  notes: `Define properties first in the dashboard (Audience → Properties). Example:
  postilon contacts create jane@example.com --first-name Jane --property plan=pro --segment seg_…`,
  async run(ctx, { values, positionals: [email] }) {
    const params: CreateContactParams = { email: email! };
    const first = str(values, "first-name");
    const last = str(values, "last-name");
    if (first !== undefined) params.first_name = first;
    if (last !== undefined) params.last_name = last;
    const language = str(values, "language");
    if (language !== undefined) params.language = language;
    if (values.unsubscribed) params.unsubscribed = true;
    const props = await properties(ctx, values);
    // A new contact has no property to remove.
    if (props) params.properties = Object.fromEntries(Object.entries(props).filter((e): e is [string, PropertyValue] => e[1] !== null));
    const segments = segmentsOf(values);
    if (segments) params.segments = segments;
    const consent = consentOption(values);
    if (consent) params.consent = consent;
    const c = await ctx.client().contacts.create(params);
    ctx.print(c, () => contactDetails(c));
  },
};

const update: Command = {
  summary: "Change a contact",
  args: ["<contact>"],
  options: { ...nameOptions, unsubscribe: { type: "boolean" }, resubscribe: { type: "boolean" } },
  help: [
    ...nameHelp,
    ["--unsubscribe, --resubscribe", "Stop or allow every broadcast to the contact"],
  ],
  notes: "An empty value, such as --property plan= or --language \"\", removes the property or the language from the contact.",
  async run(ctx, { values, positionals: [contact] }) {
    if (values.unsubscribe && values.resubscribe) throw new UsageError("Use --unsubscribe or --resubscribe, not both.");
    const params: UpdateContactParams = {};
    const first = str(values, "first-name");
    const last = str(values, "last-name");
    if (first !== undefined) params.first_name = first;
    if (last !== undefined) params.last_name = last;
    const language = str(values, "language");
    if (language !== undefined) params.language = language;
    if (values.unsubscribe) params.unsubscribed = true;
    if (values.resubscribe) params.unsubscribed = false;
    const segments = segmentsOf(values);
    if (segments) params.segments = segments;
    if (Object.keys(params).length === 0 && !values.property) {
      throw new UsageError("Pass --first-name, --last-name, --language, --property, --segment, --unsubscribe or --resubscribe.");
    }
    const props = await properties(ctx, values);
    if (props) params.properties = props;
    const consent = consentOption(values);
    if (consent) params.consent = consent;
    const c = await ctx.client().contacts.update(contact!, params);
    ctx.print(c, () => contactDetails(c));
  },
};

const remove: Command = {
  summary: "Delete a contact",
  args: ["<contact>"],
  async run(ctx, { positionals: [contact] }) {
    const res = await ctx.client().contacts.delete(contact!);
    ctx.print(res, () => `Deleted ${contact}.`);
  },
};

const consents: Command = {
  summary: "List a contact's opt-ins and opt-outs, newest first",
  args: ["<contact>"],
  options: pageOptions,
  help: pageHelp,
  notes: "Each time the contact was subscribed or unsubscribed, by whom, and how they agreed. --json also has the words they agreed to.",
  async run(ctx, { values, positionals: [contact] }) {
    const paging = page(values);
    const list = await ctx.client().contacts.listConsents(contact!, paging);
    ctx.print(list, () =>
      listTable(list, paging.offset ?? 0, "consent records", ["TIME", "CHANGE", "TOPIC", "SOURCE", "PLACE"], (r) => [
        when(r.created_at),
        r.subscription === "opt_in" ? "opted in" : "opted out",
        r.topic_id === null ? "all marketing" : (r.topic_name ?? r.topic_id),
        [r.source, r.source_id].filter(Boolean).join(" "),
        truncate(r.consent?.place ?? "-"),
      ]),
    );
  },
};

const addSegment: Command = {
  summary: "Add a contact to a segment",
  args: ["<contact>", "<segment-id>"],
  async run(ctx, { positionals: [contact, segment] }) {
    const res = await ctx.client().contacts.addToSegment(contact!, segment!);
    ctx.print(res, () => `Added ${contact} to ${segment}.`);
  },
};

const removeSegment: Command = {
  summary: "Take a contact out of a segment",
  args: ["<contact>", "<segment-id>"],
  async run(ctx, { positionals: [contact, segment] }) {
    const res = await ctx.client().contacts.removeFromSegment(contact!, segment!);
    ctx.print(res, () => `Removed ${contact} from ${segment}.`);
  },
};

const importCsv: Command = {
  summary: "Import contacts from a CSV file",
  args: ["<file>"],
  options: { "on-conflict": { type: "string" }, segment: { type: "string", multiple: true } },
  help: [
    ["--on-conflict <upsert|skip>", "Update existing contacts (default) or leave them"],
    ["--segment <id>", "Add every imported contact to this segment; repeat or separate with commas"],
  ],
  notes: `The header row names the columns: email, first_name, last_name, unsubscribed, or a property's key.
The import is all or nothing, up to 20 MB. Example:
  postilon contacts import customers.csv --segment seg_…`,
  async run(ctx, { values, positionals: [file] }) {
    const onConflict = str(values, "on-conflict");
    if (onConflict !== undefined && onConflict !== "upsert" && onConflict !== "skip") throw new UsageError("--on-conflict takes upsert or skip.");
    const data = await readFile(resolve(ctx.io.cwd, file!));
    const segments = segmentsOf(values);
    const res = await ctx.client().contacts.import({
      file: new Uint8Array(data),
      filename: basename(file!),
      ...(onConflict && { on_conflict: onConflict }),
      ...(segments && { segments }),
    });
    ctx.print(res, () =>
      details([
        ["Import", res.id],
        ["File", res.filename],
        ["Rows", number(res.rows)],
        ["Created", number(res.created)],
        ["Updated", number(res.updated)],
        ["Skipped", number(res.skipped)],
        ["Invalid", number(res.invalid)],
        ["Suppressed", number(res.suppressed)],
      ]),
    );
  },
};

export const contacts: Group = {
  summary: "Manage the contacts broadcasts and automations go to",
  commands: { list, get, create, update, remove, consents, "add-segment": addSegment, "remove-segment": removeSegment, import: importCsv },
};
