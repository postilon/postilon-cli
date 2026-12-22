import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PostilonError, type CreateTemplateParams, type Template, type TemplateVariable } from "@postilon/node";
import { str } from "../args.js";
import type { Command, Context, Values } from "../context.js";

/** A template's content in one language: `content.html` and `content.txt`, or `content.id.html` and so on. */
type Content = { subject_template: string; html_template: string; text_template: string; design?: unknown };
/** The API's template; these fields are newer than the @postilon/node this depends on. */
type Remote = Template & {
  type: string;
  alias: string | null;
  layout_id: string | null;
  design: unknown;
  translations: (Content & { language: string })[];
};
/** `template.json`. A field left out keeps what Postilon has. */
type Meta = {
  name?: string;
  type?: string;
  layout_id?: string | null;
  subject_template?: string;
  variables?: (string | Partial<TemplateVariable>)[];
  translations?: Record<string, { subject_template?: string }>;
};
type Local = { folder: string; path: string; meta: Meta; remote?: Remote };
type Result = { template: string; id: string | null; action: "created" | "updated" | "unchanged"; changes: string[]; published: boolean };

const FIELDS = ["name", "type", "layout_id", "subject_template", "variables", "translations"];

const options: Command["options"] = { dir: { type: "string", short: "d" } };
const help: [string, string][] = [["-d, --dir <path>", "Folder with one folder per template (default templates)"]];

const root = (ctx: Context, values: Values) => resolve(ctx.io.cwd, str(values, "dir") ?? "templates");

/** The folder of a template: its alias, else its ID. */
const folderOf = (t: Remote) => t.alias ?? t.id;

async function allTemplates(ctx: Context): Promise<Remote[]> {
  const all: Remote[] = [];
  for (;;) {
    const page = await ctx.client().templates.list({ limit: 1000, offset: all.length });
    all.push(...(page.data as Remote[]));
    if (!page.has_more || page.count === 0) return all;
  }
}

const contentFile = (dir: string, language: string, ext: "html" | "txt") => join(dir, ["content", language, ext].filter(Boolean).join("."));
const readIfThere = async (file: string) => (existsSync(file) ? readFile(file, "utf8") : undefined);

export const pull: Command = {
  summary: "Save every template's draft as files",
  options,
  help,
  notes: `Each template gets a folder named after its alias (its ID when it has none):
  template.json     name, type, layout, subject, variables and the subjects of its translations
  content.html      HTML; content.<language>.html for a translation
  content.txt       Plain text; content.<language>.txt for a translation

Files that are there already are replaced.`,
  async run(ctx, { values }) {
    const templates = await allTemplates(ctx);
    const folders = new Map(templates.map((t) => [t.id, folderOf(t)]));
    const pulled: { template: string; id: string }[] = [];
    for (const t of templates) {
      const dir = join(root(ctx, values), folderOf(t));
      await mkdir(dir, { recursive: true });
      const meta: Meta = {
        name: t.name,
        type: t.type,
        layout_id: t.layout_id && (folders.get(t.layout_id) ?? t.layout_id),
        subject_template: t.subject_template,
        variables: t.variables,
        translations: Object.fromEntries(t.translations.map((tr) => [tr.language, { subject_template: tr.subject_template }])),
      };
      await writeFile(join(dir, "template.json"), JSON.stringify(meta, null, 2) + "\n");
      for (const { language, content } of [{ language: "", content: t as Content }, ...t.translations.map((tr) => ({ language: tr.language, content: tr }))]) {
        for (const [ext, body] of [["html", content.html_template], ["txt", content.text_template]] as const) {
          const file = contentFile(dir, language, ext);
          if (body || existsSync(file)) await writeFile(file, body);
        }
      }
      pulled.push({ template: folderOf(t), id: t.id });
    }
    ctx.print(pulled, () => (pulled.length ? pulled.map((p) => p.template).join("\n") + `\n${pulled.length} saved in ${root(ctx, values)}.` : "No templates."));
  },
};

/** The folders of `dir` that hold a template, with the template each one is in Postilon. */
async function localTemplates(dir: string, remotes: Remote[]): Promise<Local[]> {
  const found: Local[] = [];
  const entries = existsSync(dir) ? await readdir(dir, { withFileTypes: true }) : [];
  for (const folder of entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const path = join(dir, folder);
    const json = await readIfThere(join(path, "template.json"));
    if (json === undefined && !existsSync(contentFile(path, "", "html"))) continue;
    let meta: Meta;
    try {
      meta = JSON.parse(json ?? "{}") as Meta;
    } catch (err) {
      throw new Error(`${folder}/template.json is not valid JSON: ${(err as Error).message}`);
    }
    const unknown = Object.keys(meta).find((key) => !FIELDS.includes(key));
    if (unknown) throw new Error(`${folder}/template.json has an unknown field "${unknown}". It takes ${FIELDS.join(", ")}.`);
    const remote = remotes.find((t) => t.alias === folder || t.id === folder);
    if (!remote && folder.startsWith("tmpl_")) throw new Error(`${folder}: there is no template with this ID. Name the folder after an alias to create it.`);
    found.push({ folder, path, meta, remote });
  }
  if (!found.length) throw new Error(`No templates in ${dir}. Each one is a folder with a template.json or content.html; \`postilon templates pull\` saves the ones you have.`);
  // Layouts first: a template can only name, and be published with, a layout that is there.
  const isLayout = (t: Local) => (t.remote?.type ?? t.meta.type) === "layout";
  return [...found.filter(isLayout), ...found.filter((t) => !isLayout(t))];
}

const variables = (list: Meta["variables"]) =>
  JSON.stringify(list?.map((v) => (typeof v === "string" ? [v, "string", null] : [v.key, v.type ?? "string", v.fallback_value ?? null])));

/** What the files change in the template: the API's fields, and their names for people. */
async function changesOf({ folder, path, meta, remote }: Local, remotes: Remote[]): Promise<{ params: Record<string, unknown>; changes: string[] }> {
  const params: Record<string, unknown> = {};
  const changes: string[] = [];
  const set = (field: string, label: string, value: unknown) => {
    params[field] = value;
    changes.push(label);
  };
  // An empty text would not change anything: the API keeps what it has.
  const text = (field: "name" | "type" | "subject_template" | "html_template" | "text_template", label: string, value: string | undefined) => {
    if (value && value !== remote?.[field]) set(field, label, value);
  };
  text("name", "name", meta.name ?? (remote ? undefined : folder));
  text("type", "type", meta.type);
  text("subject_template", "subject", meta.subject_template);
  text("html_template", "HTML", await readIfThere(contentFile(path, "", "html")));
  text("text_template", "text", await readIfThere(contentFile(path, "", "txt")));

  if (meta.layout_id !== undefined) {
    const layout = meta.layout_id ? remotes.find((t) => t.alias === meta.layout_id || t.id === meta.layout_id) : undefined;
    if ((layout?.id ?? meta.layout_id ?? "") !== (remote?.layout_id ?? "")) set("layout_id", "layout", meta.layout_id);
  }
  if (meta.variables && variables(meta.variables) !== variables(remote?.variables ?? [])) set("variables", "variables", meta.variables);

  if (meta.translations) {
    const before = remote?.translations ?? [];
    let changed = Object.keys(meta.translations).length !== before.length;
    const translations = [];
    for (const [language, { subject_template }] of Object.entries(meta.translations)) {
      const old = before.find((t) => t.language === language);
      const next = {
        subject_template: subject_template ?? old?.subject_template ?? "",
        html_template: (await readIfThere(contentFile(path, language, "html"))) ?? old?.html_template ?? "",
        text_template: (await readIfThere(contentFile(path, language, "txt"))) ?? old?.text_template ?? "",
      };
      const sameHtml = next.html_template === old?.html_template;
      changed ||= !sameHtml || next.subject_template !== old.subject_template || next.text_template !== old.text_template;
      // The visual editor's blocks stay with the HTML they made.
      translations.push({ language, ...next, design: sameHtml ? (old.design ?? null) : null });
    }
    if (changed) set("translations", "translations", translations);
  }
  return { params, changes };
}

export const push: Command = {
  summary: "Create and update templates from files",
  options: { ...options, publish: { type: "boolean" }, "dry-run": { type: "boolean" } },
  help: [...help, ["--publish", "Publish the templates too, so emails use them"], ["--dry-run", "Show what would change, and change nothing"]],
  notes: `Takes the files \`postilon templates pull\` saves. The folder's name is the template's alias: one that is not in
Postilon yet is created. The files replace the drafts, and only what differs is sent. Templates without a folder are
left alone.

Example:
  postilon templates push --publish`,
  async run(ctx, { values }) {
    const remotes = await allTemplates(ctx);
    const locals = await localTemplates(root(ctx, values), remotes);
    const dry = values["dry-run"] === true;
    const results: Result[] = [];
    for (const local of locals) {
      const { folder, remote } = local;
      const { params, changes } = await changesOf(local, remotes);
      const action = !remote ? "created" : changes.length ? "updated" : "unchanged";
      let saved = remote;
      let published = false;
      try {
        if (!dry && !remote) {
          saved = (await ctx.client().templates.create({ ...params, alias: folder } as unknown as CreateTemplateParams)) as Remote;
          remotes.push(saved);
        } else if (!dry && changes.length) {
          saved = (await ctx.client().templates.update(remote!.id, params)) as Remote;
        }
        published = values.publish === true && (action !== "unchanged" || saved!.status === "draft" || saved!.has_unpublished_versions);
        if (published && !dry) await ctx.client().templates.publish(saved!.id);
      } catch (err) {
        if (err instanceof PostilonError) throw new Error(`${folder}: ${err.message} (${err.code}, HTTP ${err.status})`);
        throw err;
      }
      results.push({ template: folder, id: saved?.id ?? null, action, changes, published });
      if (!ctx.json) {
        const done = [action !== "unchanged" || !published ? action : "", published ? "published" : ""].filter(Boolean).join(" and ");
        const what = action === "updated" ? ` (${changes.join(", ")})` : "";
        ctx.line(`${folder}: ${dry && done !== "unchanged" ? "would be " : ""}${done}${what}`);
        if (remote?.design && params.html_template) ctx.line("  New HTML turns this visual template into an HTML one.");
      }
    }
    if (ctx.json) ctx.print(results, () => "");
    else if (!dry && values.publish !== true && results.some((r) => r.action !== "unchanged")) ctx.line("Emails use the drafts once they are published: add --publish.");
  },
};
