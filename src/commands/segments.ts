import { jsonObject, page, pageHelp, pageOptions, str } from "../args.js";
import type { Command, Group } from "../context.js";
import { listTable, number, when } from "../format.js";

const list: Command = {
  summary: "List segments",
  async run(ctx) {
    const segments = await ctx.client().segments.list();
    ctx.print(segments, () =>
      listTable(segments, 0, "segments", ["ID", "NAME", "CONTACTS", "CREATED"], (s) => [s.id, s.name, number(s.contact_count), when(s.created_at)]),
    );
  },
};

const create: Command = {
  summary: "Create a segment",
  args: ["<name>"],
  options: { conditions: { type: "string" } },
  help: [["--conditions <json>", "Make it dynamic: it holds the contacts that meet these conditions"]],
  async run(ctx, { values, positionals: [name] }) {
    // The published SDK's types do not have conditions yet.
    const params = { name: name!, conditions: jsonObject(values, "conditions") } as { name: string };
    const s = await ctx.client().segments.create(params);
    ctx.print(s, () => `Created the segment ${s.name} (${s.id}).`);
  },
};

const remove: Command = {
  summary: "Delete a segment",
  args: ["<id>"],
  notes: "Its contacts are kept.",
  async run(ctx, { positionals: [id] }) {
    const res = await ctx.client().segments.delete(id!);
    ctx.print(res, () => `Deleted ${id}.`);
  },
};

const contacts: Command = {
  summary: "List the contacts in a segment",
  args: ["<id>"],
  options: { ...pageOptions, search: { type: "string", short: "q" } },
  help: [["-q, --search <text>", "Search the address and names"], ...pageHelp],
  async run(ctx, { values, positionals: [id] }) {
    const paging = page(values);
    const list = await ctx.client().segments.listContacts(id!, { ...paging, q: str(values, "search") });
    ctx.print(list, () =>
      listTable(list, paging.offset ?? 0, "contacts", ["ID", "EMAIL", "NAME", "SUBSCRIBED", "CREATED"], (c) => [
        c.id,
        c.email,
        [c.first_name, c.last_name].filter(Boolean).join(" "),
        c.unsubscribed ? "no" : "yes",
        when(c.created_at),
      ]),
    );
  },
};

export const segments: Group = { summary: "Manage the segments broadcasts go to", commands: { list, create, remove, contacts } };
