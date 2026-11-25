// `@postilon/node` 1.2.0 has no stream methods, so these call the API directly.
import type { Deleted, List } from "@postilon/node";
import { str } from "../args.js";
import type { Command, Group } from "../context.js";
import { listTable, when } from "../format.js";

interface Stream {
  name: string;
  description: string;
  default: boolean;
  created_at: string;
}

const list: Command = {
  summary: "List sending streams",
  async run(ctx) {
    const streams = await ctx.request<List<Stream>>("GET", "/v1/streams");
    ctx.print(streams, () =>
      listTable(streams, 0, "streams", ["NAME", "DESCRIPTION", "CREATED"], (s) => [
        s.default ? `${s.name} (default)` : s.name,
        s.description,
        when(s.created_at),
      ]),
    );
  },
};

const create: Command = {
  summary: "Create a sending stream",
  args: ["<name>"],
  options: { description: { type: "string" } },
  help: [["--description <text>", "What the stream is for"]],
  notes: `<name> is 1 to 32 lowercase letters, digits or hyphens. Example:
  postilon streams create receipts --description "Order receipts"`,
  async run(ctx, { values, positionals: [name] }) {
    const description = str(values, "description");
    const s = await ctx.request<Stream>("POST", "/v1/streams", { body: { name: name!, ...(description !== undefined && { description }) } });
    ctx.print(s, () => `Created the stream ${s.name}. Send in it with --stream ${s.name}.`);
  },
};

const remove: Command = {
  summary: "Delete a sending stream",
  args: ["<name>"],
  notes: "The default stream, transactional, cannot be deleted, nor a stream an active API key sends in.",
  async run(ctx, { positionals: [name] }) {
    const res = await ctx.request<Deleted>("DELETE", `/v1/streams/${encodeURIComponent(name!)}`);
    ctx.print(res, () => `Deleted the stream ${name}.`);
  },
};

export const streams: Group = { summary: "Manage sending streams", commands: { list, create, remove } };
