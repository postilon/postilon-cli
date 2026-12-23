import type { CreateTemplateParams, Template, TemplateVariable } from "@postilon/node";
import { content, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Context, type Group, type Values } from "../context.js";
import { details, listTable, truncate, when } from "../format.js";
import { preview, pull, push } from "./template-files.js";

const contentOptions: Command["options"] = {
  alias: { type: "string" },
  folder: { type: "string" },
  subject: { type: "string", short: "s" },
  html: { type: "string" },
  "html-file": { type: "string" },
  text: { type: "string" },
  "text-file": { type: "string" },
  variable: { type: "string", multiple: true },
};

const contentHelp: [string, string][] = [
  ["--alias <alias>", "Alias to send with instead of the ID, such as reset-password (\"\" removes it)"],
  ["--folder <name>", "Folder to keep it in (\"\" takes it out)"],
  ["-s, --subject <text>", "Subject; may use {{ variables }}"],
  ["--html <html>", "HTML body"],
  ["--html-file <path>", "HTML body from a file (- for standard input)"],
  ["--text <text>", "Plain-text body"],
  ["--text-file <path>", "Plain-text body from a file (- for standard input)"],
  ["--variable <key[:type][=fallback]>", "Declare a variable, string (default), number or list; repeat for more"],
];

/** `--variable name=there`, `--variable total:number=0`, `--variable code`: the declared variables. */
function variables(values: Values): CreateTemplateParams["variables"] {
  const v = values.variable;
  if (!Array.isArray(v)) return undefined;
  return v.map((item) => {
    const text = String(item);
    const eq = text.indexOf("=");
    const spec = eq < 0 ? text : text.slice(0, eq);
    const [key = "", type = "string", ...rest] = spec.split(":").map((s) => s.trim());
    if (!key || rest.length || (type !== "string" && type !== "number" && type !== "list") || (type === "list" && eq >= 0)) {
      throw new UsageError(`--variable takes key, key:type or key:type=fallback with type string or number, or key:list, not "${text}".`);
    }
    if (eq < 0) return { key, type, fallback_value: null };
    const fallback = text.slice(eq + 1);
    if (type === "string") return { key, type, fallback_value: fallback };
    if (!/^-?\d+(\.\d+)?$/.test(fallback.trim())) throw new UsageError(`The fallback of the number variable ${key} must be a number, not "${fallback}".`);
    return { key, type: "number", fallback_value: Number(fallback) };
  });
}

async function templateParams(ctx: Context, values: Values): Promise<Partial<CreateTemplateParams>> {
  const params: Partial<CreateTemplateParams> = {};
  const alias = str(values, "alias");
  if (alias !== undefined) params.alias = alias;
  const folder = str(values, "folder");
  if (folder !== undefined) params.folder = folder;
  const subject = str(values, "subject");
  const html = await content(ctx, values, "html");
  const text = await content(ctx, values, "text");
  if (subject !== undefined) params.subject_template = subject;
  if (html !== undefined) params.html_template = html;
  if (text !== undefined) params.text_template = text;
  const vars = variables(values);
  if (vars) params.variables = vars;
  return params;
}

/** `published`, `published, unpublished changes` or `draft`. */
function templateStatus(t: Template): string {
  return t.has_unpublished_versions ? `${t.status}, unpublished changes` : t.status;
}

/** `name (fallback "there")`, `total (number)`: each variable's type when not a string, and its fallback. */
function variableList(vars: TemplateVariable[] | undefined): string | undefined {
  return vars
    ?.map((v) => {
      const notes = [v.type === "string" ? "" : v.type, v.fallback_value != null ? `fallback ${JSON.stringify(v.fallback_value)}` : ""].filter(Boolean);
      return notes.length ? `${v.key} (${notes.join(", ")})` : v.key;
    })
    .join(", ");
}

function templateDetails(t: Template): string {
  let text = details([
    ["ID", t.id],
    ["Name", t.name],
    ["Alias", t.alias],
    ["Folder", t.folder],
    ["Status", templateStatus(t)],
    ["Published", when(t.published_at)],
    ["Subject", t.subject_template],
    ["Variables", variableList(t.variables)],
    ["Updated", when(t.updated_at)],
    ["Created", when(t.created_at)],
  ]);
  if (t.text_template) text += `\n\nText:\n${t.text_template.trimEnd()}`;
  if (t.html_template) text += `\n\nHTML:\n${t.html_template.trimEnd()}`;
  return text;
}

const list: Command = {
  summary: "List templates",
  options: { ...pageOptions, folder: { type: "string" } },
  help: [["--folder <name>", "Only the templates in this folder"], ...pageHelp],
  async run(ctx, { values }) {
    const paging = page(values);
    const templates = await ctx.client().templates.list({ ...paging, folder: str(values, "folder") });
    ctx.print(templates, () =>
      listTable(templates, paging.offset ?? 0, "templates", ["ID", "NAME", "FOLDER", "STATUS", "SUBJECT", "UPDATED"], (t) => [
        t.id,
        truncate(t.name, 32),
        t.folder ?? "-",
        templateStatus(t),
        truncate(t.subject_template),
        when(t.updated_at),
      ]),
    );
  },
};

const get: Command = {
  summary: "Show a template",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const t = await ctx.client().templates.get(id!);
    ctx.print(t, () => templateDetails(t));
  },
};

const create: Command = {
  summary: "Create a template",
  args: ["<name>"],
  options: contentOptions,
  help: contentHelp,
  notes: `The template is a draft: publish it with \`postilon templates publish <id>\` before sending with it.

Example:
  postilon templates create "Welcome" -s "Welcome, {{ name }}" --html-file welcome.html --variable name=there`,
  async run(ctx, { values, positionals: [name] }) {
    const t = await ctx.client().templates.create({ name: name!, ...(await templateParams(ctx, values)) });
    ctx.print(t, () => templateDetails(t));
  },
};

const update: Command = {
  summary: "Change a template's draft",
  args: ["<id>"],
  options: { ...contentOptions, name: { type: "string" }, "no-variables": { type: "boolean" } },
  help: [["--name <name>", "New name"], ...contentHelp, ["--no-variables", "Declare no variables"]],
  notes: "--variable replaces the declared variables with the ones given.",
  async run(ctx, { values, positionals: [id] }) {
    const params = await templateParams(ctx, values);
    const name = str(values, "name");
    if (name !== undefined) params.name = name;
    if (values["no-variables"]) {
      if (params.variables) throw new UsageError("Use --variable or --no-variables, not both.");
      params.variables = [];
    }
    if (Object.keys(params).length === 0) throw new UsageError("Pass at least one of --name, --alias, --folder, --subject, --html, --text, --variable, --no-variables.");
    const t = await ctx.client().templates.update(id!, params);
    ctx.print(t, () => templateDetails(t));
  },
};

const publish: Command = {
  summary: "Publish a template's draft",
  args: ["<id>"],
  notes: "Emails sent with the template from then on use the published version. Until a template is first published, sending with it fails.",
  async run(ctx, { positionals: [id] }) {
    const t = await ctx.client().templates.publish(id!);
    ctx.print(t, () => `Published ${t.id}.`);
  },
};

const duplicate: Command = {
  summary: "Copy a template's draft into a new draft template",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const t = await ctx.client().templates.duplicate(id!);
    ctx.print(t, () => `Duplicated ${id} as ${t.id} (${t.name}).`);
  },
};

const remove: Command = {
  summary: "Delete a template",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const res = await ctx.client().templates.delete(id!);
    ctx.print(res, () => `Deleted ${id}.`);
  },
};

export const templates: Group = {
  summary: "Manage and publish email templates",
  commands: { list, get, create, update, publish, duplicate, remove, pull, push, preview },
};
