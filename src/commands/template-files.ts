import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PostilonError, type CreateTemplateParams, type Template, type TemplateVariable } from "@postilon/node";
import { str } from "../args.js";
import { UsageError, type Command, type Context, type Values } from "../context.js";
import { fill, inHtmlLayout, inLayout } from "../template-preview.js";

/** A template's content in one language: `content.html` and `content.txt`, or `content.id.html` and so on. */
type Content = { subject_template: string; html_template: string; text_template: string; design?: unknown };
/** `template.json`. A field left out keeps what Postilon has. */
type Meta = {
  name?: string;
  type?: string;
  folder?: string | null;
  layout_id?: string | null;
  subject_template?: string;
  variables?: (string | Partial<TemplateVariable>)[];
  translations?: Record<string, { subject_template?: string }>;
};
type Local = { folder: string; path: string; meta: Meta; remote?: Template };
type Result = { template: string; id: string | null; action: "created" | "updated" | "unchanged"; changes: string[]; published: boolean };

const FIELDS = ["name", "type", "folder", "layout_id", "subject_template", "variables", "translations"];

const options: Command["options"] = { dir: { type: "string", short: "d" } };
const help: [string, string][] = [["-d, --dir <path>", "Folder with one folder per template (default templates)"]];

const root = (ctx: Context, values: Values) => resolve(ctx.io.cwd, str(values, "dir") ?? "templates");

/** The folder of a template: its alias, else its ID. */
const folderOf = (t: Template) => t.alias ?? t.id;

async function allTemplates(ctx: Context): Promise<Template[]> {
  const all: Template[] = [];
  for (;;) {
    const page = await ctx.client().templates.list({ limit: 1000, offset: all.length });
    all.push(...(page.data));
    if (!page.has_more || page.count === 0) return all;
  }
}

const contentFile = (dir: string, language: string, ext: "html" | "txt") => join(dir, ["content", language, ext].filter(Boolean).join("."));
export const readIfThere = async (file: string) => (existsSync(file) ? readFile(file, "utf8") : undefined);

export const pull: Command = {
  summary: "Save every template's draft as files",
  options,
  help,
  notes: `Each template gets a folder named after its alias (its ID when it has none):
  template.json     name, type, folder in Postilon, layout, subject, variables and the subjects of its translations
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
        folder: t.folder,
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

/** The folders of `dir` that hold a template, with the template each one is in Postilon, when `remotes` has those. */
async function localTemplates(dir: string, remotes?: Template[]): Promise<Local[]> {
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
    const remote = remotes?.find((t) => t.alias === folder || t.id === folder);
    if (remotes && !remote && folder.startsWith("tmpl_")) throw new Error(`${folder}: there is no template with this ID. Name the folder after an alias to create it.`);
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
async function changesOf({ folder, path, meta, remote }: Local, remotes: Template[]): Promise<{ params: Record<string, unknown>; changes: string[] }> {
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

  if (meta.folder !== undefined && (meta.folder ?? "") !== (remote?.folder ?? "")) set("folder", "folder", meta.folder);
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
          saved = await ctx.client().templates.create({ ...params, alias: folder } as unknown as CreateTemplateParams);
          remotes.push(saved);
        } else if (!dry && changes.length) {
          saved = await ctx.client().templates.update(remote!.id, params);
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

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One template in one language as an email would show it, inside its layout. */
async function shown(local: Local, all: Local[], language: string) {
  const { path, meta } = local;
  const read = async (dir: string, ext: "html" | "txt") => (await readIfThere(contentFile(dir, language, ext))) ?? (await readIfThere(contentFile(dir, "", ext))) ?? "";
  const layout = all.find((t) => t.folder === meta.layout_id);
  const samples: Record<string, string> = {};
  for (const v of meta.variables ?? []) if (typeof v !== "string" && v.key && v.fallback_value != null) samples[v.key] = String(v.fallback_value);
  return {
    subject: fill(meta.translations?.[language]?.subject_template || meta.subject_template || "", samples),
    html: fill(inHtmlLayout(layout ? await read(layout.path, "html") : "", await read(path, "html")), samples),
    text: fill(inLayout(layout ? await read(layout.path, "txt") : "", await read(path, "txt")), samples),
  };
}

/** The preview page: the templates on the left, and the one chosen in a frame without scripts. */
function previewPage(all: Local[], local: Local, language: string, view: string, content: Awaited<ReturnType<typeof shown>>) {
  const link = (label: string, on: boolean, to: { folder?: string; language?: string; view?: string }) => {
    const q = new URLSearchParams({ template: to.folder ?? local.folder, language: to.language ?? language, view: to.view ?? view });
    return `<a href="/?${escape(q.toString())}"${on ? ' aria-current="true"' : ""}>${escape(label)}</a>`;
  };
  const languages = Object.keys(local.meta.translations ?? {});
  const body =
    view === "text"
      ? `<pre>${escape(content.text || "(no plain text)")}</pre>`
      : `<iframe title="Preview" sandbox srcdoc="${escape(content.html || "(no HTML)")}"${view === "phone" ? ' style="max-width:390px"' : ""}></iframe>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(local.folder)} · Postilon preview</title>
<style>
:root{color-scheme:light dark;--line:light-dark(#e4e4e7,#3f3f46);--muted:light-dark(#52525b,#a1a1aa)}
body{margin:0;display:grid;grid-template-columns:220px 1fr;height:100vh;font:14px/1.5 system-ui,sans-serif}
nav{border-right:1px solid var(--line);padding:16px;overflow:auto}
nav a,header a{display:block;padding:4px 8px;border-radius:6px;color:var(--muted);text-decoration:none}
a[aria-current]{background:var(--line);color:inherit;font-weight:600}
main{display:flex;flex-direction:column;min-width:0}
header{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line)}
header strong{flex:1;min-width:200px}
iframe{flex:1;width:100%;margin:0 auto;border:0;background:#fff}
pre{margin:0;padding:16px;overflow:auto;white-space:pre-wrap}
</style></head><body>
<nav>${all.map((t) => link(t.folder, t === local, { folder: t.folder, language: "" })).join("")}</nav>
<main><header><strong>${escape(content.subject || "(no subject)")}</strong>
${languages.length ? [["Main", ""], ...languages.map((l) => [l, l])].map(([label, l]) => link(label!, l === language, { language: l })).join("") : ""}
${["desktop", "phone", "text"].map((v) => link(v[0]!.toUpperCase() + v.slice(1), v === view, { view: v })).join("")}</header>
${body}</main>
<script>
let seen;
setInterval(async () => {
  const now = await fetch("/version").then((r) => r.text()).catch(() => seen);
  if (seen !== undefined && now !== seen) location.reload();
  seen = now;
}, 1000);
</script></body></html>`;
}

/** Changes whenever a file in the templates' folders does. */
async function version(dir: string) {
  const times: string[] = [];
  const folders = existsSync(dir) ? (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()) : [];
  for (const { name } of folders) {
    for (const file of await readdir(join(dir, name))) {
      times.push(`${name}/${file}:${(await stat(join(dir, name, file)).catch(() => undefined))?.mtimeMs}`);
    }
  }
  return createHash("sha256").update(times.sort().join("\n")).digest("hex");
}

export const preview: Command = {
  summary: "Show the templates' files in a browser while you edit them",
  options: { ...options, port: { type: "string", short: "p" } },
  help: [...help, ["-p, --port <number>", "Port on this computer (default 4400)"]],
  notes: `Opens nothing by itself: go to the address it prints. The page reloads when a file changes. Variables show their
fallback, or their name; a block such as {{#if}} is shown, and a list has two items. It needs no API key, and
only this computer can open it.

Example:
  postilon templates preview --dir emails`,
  async run(ctx, { values }) {
    const dir = root(ctx, values);
    const port = Number(str(values, "port") ?? 4400);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port takes a number from 1 to 65535.");
    await localTemplates(dir); // says at once when there are none
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      // Another site cannot read the files by pointing its own name at this computer.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return void res.writeHead(403).end();
      try {
        if (url.pathname === "/version") return void res.end(await version(dir));
        if (url.pathname !== "/") return void res.writeHead(404).end();
        const all = await localTemplates(dir);
        const local = all.find((t) => t.folder === url.searchParams.get("template")) ?? all.find((t) => t.meta.type !== "layout") ?? all[0]!;
        const asked = url.searchParams.get("language") ?? "";
        const language = asked in (local.meta.translations ?? {}) ? asked : "";
        const view = url.searchParams.get("view") ?? "desktop";
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(previewPage(all, local, language, view, await shown(local, all, language)));
      } catch (err) {
        // Such as a template.json that is not finished yet: the page tries again.
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", Refresh: "2" });
        res.end(`<!doctype html><meta charset="utf-8"><title>Postilon preview</title><p>${escape((err as Error).message)}</p>`);
      }
    });
    await new Promise<void>((done, fail) => {
      server.once("error", (err: NodeJS.ErrnoException) =>
        fail(err.code === "EADDRINUSE" ? new Error(`Port ${port} is in use. Choose another with --port.`) : err),
      );
      server.listen(port, "127.0.0.1", done);
    });
    ctx.line(`Preview of ${dir}: http://localhost:${(server.address() as { port: number }).port}\nPress Ctrl+C to stop.`);
    await new Promise<void>((done) => ctx.io.onInterrupt(done));
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  },
};
