import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PostilonError, type Automation, type UpdateAutomationParams } from "@postilon/node";
import { str } from "../args.js";
import type { Command, Context, Values } from "../context.js";
import { readIfThere } from "./template-files.js";

type Json = Record<string, unknown>;
/** A step, loosely typed, so a step type or field added later is kept as it is. */
type Step = { key: string; type: string; config?: Json; branches?: { condition_met?: Step[]; condition_not_met?: Step[] } };
/** `automation.json`. A field left out keeps what Postilon has. */
type Meta = Json & { name?: string; status?: string; steps?: Step[] };
type Local = { folder: string; path: string; meta: Meta };
type Change = { local: Local; remote?: Automation; params: Json; changes: string[]; activate: boolean };
type Result = { automation: string; id: string | null; action: "created" | "updated" | "unchanged"; changes: string[]; activated: boolean };

/** The fields besides the name, and their names for people. */
const LABELS: Record<string, string> = { trigger: "trigger", steps: "steps", exit_events: "exit events", exit_condition: "exit condition", goal: "goal" };
const FIELDS = ["name", "status", ...Object.keys(LABELS)];

const options: Command["options"] = { dir: { type: "string", short: "d" } };
const help: [string, string][] = [["-d, --dir <path>", "Folder with one folder per automation (default automations)"]];

const root = (ctx: Context, values: Values) => resolve(ctx.io.cwd, str(values, "dir") ?? "automations");

/** Every automation with its steps' configs, which a list leaves out. */
async function allAutomations(ctx: Context): Promise<Automation[]> {
  const client = ctx.client();
  const all: Automation[] = [];
  for (;;) {
    const page = await client.automations.list({ limit: 1000, offset: all.length });
    for (const { id } of page.data) all.push(await client.automations.get(id));
    if (!page.has_more || page.count === 0) return all;
  }
}

/** The emails of the steps, in every branch: what holds the content, and the start of its files' names. */
function emails(steps: Step[] = []): { file: string; content: Json }[] {
  return steps.flatMap((s) => {
    const found = [...emails(s.branches?.condition_met), ...emails(s.branches?.condition_not_met)];
    if (s.type !== "send_email" || !s.config) return found;
    const test = s.config.ab_test as (Json & { more_versions?: Json[] }) | undefined;
    return [
      { file: s.key, content: s.config },
      ...(test ? [test, ...(test.more_versions ?? [])].map((content, i) => ({ file: `${s.key}.${"bcd"[i]}`, content })) : []),
      ...((s.config.translations as Json[] | undefined) ?? []).map((content) => ({ file: `${s.key}.${content.language}`, content })),
      ...found,
    ];
  });
}

/** Copies the automation's JSON with each segment and topic it names, in steps and in conditions, passed through `name`. */
function mapRefs<T>(value: T, name: (kind: "segment" | "topic", ref: string) => string): T {
  if (Array.isArray(value)) return value.map((v) => mapRefs(v, name)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (typeof v === "string" && v) {
        if (key === "segment_id") return [key, name("segment", v)];
        if (key === "topic_id") return [key, name("topic", v)];
        const field = key === "field" && /^(segment|topic)\.(.+)$/s.exec(v);
        if (field) return [key, `${field[1]}.${name(field[1] as "segment" | "topic", field[2]!)}`];
      }
      // A contact's properties have names of their own, and a design is the visual editor's.
      return [key, key === "properties" || key === "design" ? v : mapRefs(v, name)];
    }),
  ) as T;
}

const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);

/** The same text for the same automation, however its fields are ordered and whether empty ones are written down. */
function canonical(value: unknown): string {
  const copy = structuredClone(value) as Json;
  for (const { content } of emails(Array.isArray(copy) ? (copy as Step[]) : [])) {
    for (const [key, v] of Object.entries(content)) if (empty(v)) delete content[key];
    if (Array.isArray(content.reply_to)) content.reply_to = content.reply_to.join(", ");
    if (content.metric === "opened") delete content.metric; // the default
  }
  return JSON.stringify(copy ?? null, (_, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** What Postilon sets itself, and a file does not have. */
function withoutTestStart(steps: Step[]): Step[] {
  const copy = structuredClone(steps);
  for (const { content } of emails(copy)) delete content.started_at;
  return copy;
}

/** The automations' folders in `dir`. */
async function localAutomations(dir: string): Promise<Local[]> {
  const found: Local[] = [];
  const entries = existsSync(dir) ? await readdir(dir, { withFileTypes: true }) : [];
  for (const folder of entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const path = join(dir, folder);
    const json = await readIfThere(join(path, "automation.json"));
    if (json === undefined) continue;
    let meta: Meta;
    try {
      meta = JSON.parse(json) as Meta;
    } catch (err) {
      throw new Error(`${folder}/automation.json is not valid JSON: ${(err as Error).message}`);
    }
    found.push({ folder, path, meta });
  }
  return found;
}

/** `Welcome series!` → `welcome-series`. */
const slug = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");

export const pull: Command = {
  summary: "Save every automation as files",
  options,
  help,
  notes: `Each automation gets a folder named after it:
  automation.json   name, status, trigger, steps, exit events, exit condition and goal
  <step>.html       HTML of the email step with that key, and <step>.txt its plain text;
                    <step>.<language>.html for a translation, <step>.b.html for version B of an A/B test

Segments and topics are written by name, so the files also work in another workspace. Files that are there
already are replaced.`,
  async run(ctx, { values }) {
    const dir = root(ctx, values);
    const automations = await allAutomations(ctx);
    const [segments, topics] = [await ctx.client().segments.list(), await ctx.client().topics.list()];
    const nameOf = (kind: "segment" | "topic", id: string) => {
      const all = kind === "segment" ? segments.data : topics.data;
      const name = all.find((r) => r.id === id)?.name;
      return name && all.filter((r) => r.name === name).length === 1 ? name : id;
    };
    // An automation keeps the folder it has, whatever that is called.
    const folders = new Map((await localAutomations(dir)).map((l) => [l.meta.name ?? l.folder, l.folder]));
    const pulled: { automation: string; id: string }[] = [];
    const skipped: Automation[] = [];
    for (const a of automations) {
      if (!a.name || automations.filter((other) => other.name === a.name).length > 1) {
        skipped.push(a);
        continue;
      }
      let folder = folders.get(a.name);
      if (!folder) {
        const base = slug(a.name) || a.id;
        folder = base;
        for (let n = 2; [...folders.values()].includes(folder); n++) folder = `${base}-${n}`;
        folders.set(a.name, folder);
      }
      const path = join(dir, folder);
      await mkdir(path, { recursive: true });
      const steps = withoutTestStart(a.steps as Step[]);
      for (const { file, content } of emails(steps)) {
        for (const [ext, field] of [["html", "html"], ["txt", "text"]] as const) {
          const body = (content[field] as string | undefined) ?? "";
          const target = join(path, `${file}.${ext}`);
          if (body || existsSync(target)) await writeFile(target, body);
          delete content[field];
        }
        delete content.design;
      }
      const meta = { name: a.name, status: a.status, trigger: a.trigger, steps, exit_events: a.exit_events, exit_condition: a.exit_condition, goal: a.goal };
      await writeFile(join(path, "automation.json"), JSON.stringify(mapRefs(meta, nameOf), null, 2) + "\n");
      pulled.push({ automation: folder, id: a.id });
    }
    ctx.print(pulled, () =>
      [
        ...pulled.map((p) => p.automation),
        ...skipped.map((a) => `Skipped ${a.id}: ${a.name ? `another automation is also named "${a.name}"` : "it has no name"}. push finds an automation by its name.`),
        pulled.length ? `${pulled.length} saved in ${dir}.` : "No automations saved.",
      ].join("\n"),
    );
  },
};

/** The automation as the files have it, for the API; the visual editor's blocks stay with the HTML they made. */
async function fromFiles({ folder, path, meta }: Local, remote: Automation | undefined, idOf: (kind: "segment" | "topic", ref: string) => string): Promise<Json> {
  const next = mapRefs(meta, idOf);
  const check = (steps: Step[] = []) => {
    for (const s of steps) {
      if (!/^[A-Za-z0-9_-]{1,50}$/.test(s.key ?? "")) throw new Error(`${folder}: every step needs a key of 1 to 50 letters, digits, - or _.`);
      check(s.branches?.condition_met);
      check(s.branches?.condition_not_met);
    }
  };
  check(next.steps);
  const before = new Map(emails(remote?.steps as Step[] | undefined).map((e) => [e.file, e.content]));
  for (const { file, content } of emails(next.steps)) {
    for (const [ext, field] of [["html", "html"], ["txt", "text"]] as const) {
      const body = await readIfThere(join(path, `${file}.${ext}`));
      if (body !== undefined) content[field] = body;
    }
    const old = before.get(file);
    if (old?.design && (old.html ?? "") === (content.html ?? "")) content.design = old.design;
  }
  return next;
}

/** Changes an active automation: paused, changed and on again. When that fails, the old one is put back. */
async function replaceActive(ctx: Context, remote: Automation, params: Json) {
  const { automations } = ctx.client();
  await automations.pause(remote.id);
  try {
    await automations.update(remote.id, params);
    await automations.activate(remote.id);
  } catch (err) {
    const old = Object.fromEntries(Object.keys(params).map((key) => [key, remote[key as keyof Automation]]));
    try {
      await automations.update(remote.id, old);
      await automations.activate(remote.id);
    } catch {
      ctx.io.writeError(`${remote.name} is paused now: it could not be turned on again. Check it in the dashboard.\n`);
    }
    throw err;
  }
}

export const push: Command = {
  summary: "Create and update automations from files",
  options: { ...options, activate: { type: "boolean" }, "dry-run": { type: "boolean" } },
  help: [
    ...help,
    ["--activate", "Change active automations, and turn on new ones and drafts whose status is active"],
    ["--dry-run", "Show what would change, and change nothing"],
  ],
  notes: `Takes the files \`postilon automations pull\` saves. The name in automation.json finds the automation: one that is
not in Postilon yet is created. Only what differs is sent. Automations without a folder are left alone.

An active automation is changed only with --activate, which pauses it for a moment. A new one or a draft is
turned on when its status in automation.json is active or left out. One that is paused in Postilon stays paused:
turn it on with \`postilon automations activate\`.

Example:
  postilon automations push --activate`,
  async run(ctx, { values }) {
    const dir = root(ctx, values);
    const dry = values["dry-run"] === true;
    const turnOn = values.activate === true;
    const locals = await localAutomations(dir);
    if (!locals.length) throw new Error(`No automations in ${dir}. Each one is a folder with an automation.json; \`postilon automations pull\` saves the ones you have.`);
    const remotes = await allAutomations(ctx);
    const [segments, topics] = [await ctx.client().segments.list(), await ctx.client().topics.list()];

    // Everything is checked before anything is changed.
    const plan: Change[] = [];
    for (const local of locals) {
      const { folder, meta } = local;
      const unknown = Object.keys(meta).find((key) => !FIELDS.includes(key));
      if (unknown) throw new Error(`${folder}/automation.json has an unknown field "${unknown}". It takes ${FIELDS.join(", ")}.`);
      if (meta.status !== undefined && !["draft", "active", "paused"].includes(meta.status)) {
        throw new Error(`${folder}/automation.json: status is active, draft or paused.`);
      }
      const name = meta.name ?? folder;
      const same = remotes.filter((a) => a.name === name);
      if (same.length > 1) throw new Error(`${folder}: ${same.length} automations are named "${name}". Give each its own name first.`);
      const twin = plan.find((p) => (p.local.meta.name ?? p.local.folder) === name);
      if (twin) throw new Error(`${folder}: ${twin.local.folder} has the same name, "${name}".`);
      const remote = same[0];
      const next = await fromFiles(local, remote, (kind, ref) => {
        const all = kind === "segment" ? segments.data : topics.data;
        const byId = all.find((r) => r.id === ref);
        const byName = all.filter((r) => r.name === ref);
        if (byId || byName.length === 1) return (byId ?? byName[0]!).id;
        if (JSON.stringify(remote ?? "").includes(`${ref}"`)) return ref; // the ID of one deleted since, as the automation still has it
        throw new Error(`${folder}: ${byName.length ? `${byName.length} ${kind}s are named` : `there is no ${kind}`} "${ref}"${byName.length ? "; use the ID" : ""}.`);
      });
      const params: Json = remote ? {} : { name };
      const changes: string[] = [];
      for (const [field, label] of Object.entries(LABELS)) {
        if (next[field] === undefined) continue;
        const old = remote?.[field as keyof Automation];
        if (canonical(next[field]) === canonical(field === "steps" ? withoutTestStart((old ?? []) as Step[]) : old)) continue;
        params[field] = next[field];
        changes.push(label);
      }
      const on = !meta.status || meta.status === "active";
      const activate = turnOn && (remote?.status === "active" ? changes.length > 0 : on && remote?.status !== "paused");
      plan.push({ local, remote, params, changes, activate });
    }
    const active = plan.filter((p) => p.remote?.status === "active" && p.changes.length);
    if (active.length && !turnOn && !dry) {
      throw new Error(`${active.map((p) => p.local.folder).join(", ")}: active, so nothing was changed. Add --activate to change ${active.length > 1 ? "them" : "it"}.`);
    }

    const results: Result[] = [];
    for (const { local, remote, params, changes, activate } of plan) {
      const { folder } = local;
      const action = !remote ? "created" : changes.length ? "updated" : "unchanged";
      let id = remote?.id ?? null;
      if (!dry) {
        try {
          if (remote?.status === "active" && changes.length) await replaceActive(ctx, remote, params);
          else {
            if (!remote) id = (await ctx.client().automations.create(params as UpdateAutomationParams)).id;
            else if (changes.length) await ctx.client().automations.update(remote.id, params);
            if (activate) await ctx.client().automations.activate(id!);
          }
        } catch (err) {
          if (err instanceof PostilonError) throw new Error(`${folder}: ${err.message} (${err.code}, HTTP ${err.status})`);
          throw err;
        }
      }
      results.push({ automation: folder, id, action, changes, activated: activate });
      if (!ctx.json) {
        const done = [action !== "unchanged" || !activate ? action : "", activate ? "activated" : ""].filter(Boolean).join(" and ");
        const what = action === "updated" ? ` (${changes.join(", ")})` : "";
        const note =
          remote?.status === "paused" && action === "updated" ? "; it stays paused"
          : remote?.status === "active" && action === "updated" && !turnOn ? "; it is active, so this needs --activate"
          : turnOn && !activate && remote?.status !== "active" && remote?.status !== "paused" ? `; it stays a draft, as its status is ${local.meta.status}`
          : "";
        ctx.line(`${folder}: ${dry && done !== "unchanged" ? "would be " : ""}${done}${what}${note}`);
      }
    }
    if (ctx.json) ctx.print(results, () => "");
    else if (!dry && !turnOn && results.some((r) => r.action === "created")) ctx.line("New automations are drafts: `postilon automations activate <id>` turns one on, or push with --activate.");
  },
};
