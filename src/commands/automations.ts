import type { Automation, AutomationRunStatus } from "@postilon/node";
import { list as listOf, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, number, table, truncate, when } from "../format.js";

/** `event user.created`, `segment seg_…`, `property plan`, or `-` without a trigger. */
function trigger(a: Automation): string {
  const t = a.trigger;
  if (!t?.type) return "-";
  return `${t.type} ${t.event_name ?? t.segment_id ?? t.property ?? ""}`.trim();
}

function automationDetails(a: Automation): string {
  let text = details([
    ["ID", a.id],
    ["Name", a.name],
    ["Status", a.status],
    ["Trigger", trigger(a)],
    ["Activated", when(a.activated_at)],
    ["Created", when(a.created_at)],
    ["Updated", when(a.updated_at)],
  ]);
  if (a.steps.length) {
    text +=
      "\n\n" +
      table(
        ["STEP", "TYPE", "DETAIL"],
        a.steps.map((s) => [
          s.key,
          s.type,
          s.type === "send_email" ? truncate(s.config?.subject ?? "") : s.type === "delay" ? (s.config?.duration ?? "") : "",
        ]),
      );
  }
  if (a.stats) {
    const s = a.stats;
    text +=
      "\n\n" +
      table(
        ["RUNS", "RUNNING", "COMPLETED", "FAILED", "CANCELLED", "SKIPPED", "QUOTA EXCEEDED", "EMAILS"],
        [[s.runs, s.running, s.completed, s.failed, s.cancelled, s.skipped, s.quota_exceeded, s.emails].map(number)],
      );
  }
  return text;
}

const list: Command = {
  summary: "List automations",
  options: { ...pageOptions, status: { type: "string" } },
  help: [["--status <status>", "draft, active or paused"], ...pageHelp],
  async run(ctx, { values }) {
    const status = str(values, "status");
    if (status !== undefined && status !== "draft" && status !== "active" && status !== "paused") {
      throw new UsageError("--status takes draft, active or paused.");
    }
    const paging = page(values);
    const automations = await ctx.client().automations.list({ ...paging, status });
    ctx.print(automations, () =>
      listTable(automations, paging.offset ?? 0, "automations", ["ID", "NAME", "STATUS", "TRIGGER", "STEPS", "UPDATED"], (a) => [
        a.id,
        truncate(a.name, 32),
        a.status,
        truncate(trigger(a), 32),
        String(a.steps.length),
        when(a.updated_at),
      ]),
    );
  },
};

const get: Command = {
  summary: "Show an automation, its steps and its stats",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const a = await ctx.client().automations.get(id!);
    ctx.print(a, () => automationDetails(a));
  },
};

const activate: Command = {
  summary: "Check an automation and turn it on",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const a = await ctx.client().automations.activate(id!);
    ctx.print(a, () => `Activated ${a.id}: it runs on ${trigger(a)}.`);
  },
};

const pause: Command = {
  summary: "Stop new runs of an automation",
  args: ["<id>"],
  notes: "Runs in progress wait at their step until it is activated again.",
  async run(ctx, { positionals: [id] }) {
    const a = await ctx.client().automations.pause(id!);
    ctx.print(a, () => `Paused ${a.id}.`);
  },
};

const runs: Command = {
  summary: "List an automation's runs, newest first",
  args: ["<id>"],
  options: { ...pageOptions, status: { type: "string", multiple: true } },
  help: [["--status <status>", "running, completed, failed, cancelled, skipped or quota_exceeded; repeat or separate with commas"], ...pageHelp],
  async run(ctx, { values, positionals: [id] }) {
    const paging = page(values);
    const status = listOf(values, "status") as AutomationRunStatus[] | undefined;
    const list = await ctx.client().automations.listRuns(id!, { ...paging, status });
    ctx.print(list, () =>
      listTable(list, paging.offset ?? 0, "runs", ["ID", "EMAIL", "STATUS", "STEP", "STARTED"], (r) => [
        r.id,
        r.email,
        r.status_reason ? `${r.status} (${r.status_reason})` : r.status,
        r.current_step,
        when(r.started_at),
      ]),
    );
  },
};

export const automations: Group = { summary: "Follow, activate and pause automations", commands: { list, get, activate, pause, runs } };
