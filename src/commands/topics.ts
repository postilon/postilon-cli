import type { CreateTopicParams } from "@postilon/node";
import { str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { listTable, truncate, when } from "../format.js";

const list: Command = {
  summary: "List topics",
  async run(ctx) {
    const topics = await ctx.client().topics.list();
    ctx.print(topics, () =>
      listTable(topics, 0, "topics", ["ID", "NAME", "DEFAULT", "VISIBILITY", "CREATED"], (t) => [
        t.id,
        truncate(t.name, 32),
        t.default_subscription,
        t.visibility,
        when(t.created_at),
      ]),
    );
  },
};

const create: Command = {
  summary: "Create a topic",
  args: ["<name>"],
  options: { default: { type: "string" }, description: { type: "string" }, visibility: { type: "string" } },
  help: [
    ["--default <opt_in|opt_out>", "Whether contacts get it until they choose (required; cannot change later)"],
    ["--description <text>", "What the topic's email is about"],
    ["--visibility <private|public>", "public shows it on every contact's preference page (default private)"],
  ],
  notes: `Example:
  postilon topics create "Product updates" --default opt_in --visibility public`,
  async run(ctx, { values, positionals: [name] }) {
    const def = str(values, "default");
    if (def !== "opt_in" && def !== "opt_out") throw new UsageError("--default takes opt_in or opt_out.");
    const visibility = str(values, "visibility");
    if (visibility !== undefined && visibility !== "private" && visibility !== "public") throw new UsageError("--visibility takes private or public.");
    const params: CreateTopicParams = { name: name!, default_subscription: def };
    const description = str(values, "description");
    if (description !== undefined) params.description = description;
    if (visibility) params.visibility = visibility;
    const t = await ctx.client().topics.create(params);
    ctx.print(t, () => `Created the topic ${t.name} (${t.id}).`);
  },
};

const remove: Command = {
  summary: "Delete a topic",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const res = await ctx.client().topics.delete(id!);
    ctx.print(res, () => `Deleted ${id}.`);
  },
};

export const topics: Group = { summary: "Manage the topics contacts subscribe to", commands: { list, create, remove } };
