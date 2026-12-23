import type { Form } from "@postilon/node";
import { page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, number, truncate, when } from "../format.js";

function formDetails(f: Form): string {
  return details([
    ["ID", f.id],
    ["Name", f.name],
    ["Status", f.status],
    ["Page", f.url],
    ["Title", f.title],
    ["Fields", f.fields.map((x) => (x.required ? `${x.key} (required)` : x.key)).join(", ")],
    ["Segments", f.segment_ids.join(", ")],
    ["Topics", f.topic_ids.join(", ")],
    ["Double opt-in", f.double_opt_in ? "on" : "off"],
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
  summary: "Follow and pause signup forms",
  commands: { list, get, submissions, pause: turn("paused"), resume: turn("active") },
};
