import type { Automation, AutomationCondition, AutomationRun, AutomationRunStatus } from "@postilon/node";
import { jsonObject, list as listOf, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, number, table, truncate, when } from "../format.js";

/**
 * A step as the API returns it: also `add_to_segment` and `contact_update`,
 * which @postilon/node's `AutomationStep` does not list yet.
 */
interface Step {
  key: string;
  type: string;
  config?: Record<string, unknown>;
  branches?: { condition_met: Step[]; condition_not_met: Step[] };
}

/** `event user.created`, `segment seg_…`, `property plan`, or `-` without a trigger. */
function trigger(a: Automation): string {
  const t = a.trigger;
  if (!t?.type) return "-";
  return `${t.type} ${t.event_name ?? t.segment_id ?? t.property ?? ""}`.trim();
}

/** `event.plan eq "pro"`, `contact.plan exists and (a or b)`. */
function condition(c: AutomationCondition | undefined): string {
  if (c?.type === "and" || c?.type === "or") {
    return (c.rules ?? []).map((r) => (r.type === "rule" ? condition(r) : `(${condition(r)})`)).join(` ${c.type} `);
  }
  if (c?.type !== "rule") return "";
  const v = c.value as unknown;
  if (v === undefined) return `${c.field} ${c.operator}`;
  const isVar = v !== null && typeof v === "object" && "var" in v;
  return `${c.field} ${c.operator} ${isVar ? String((v as { var: unknown }).var) : JSON.stringify(v)}`;
}

/** `first_name=Ann, plan=pro, trial_ends=null`: properties next to the other fields. */
function changes(c: Record<string, unknown> = {}): string {
  const { properties, ...fields } = c;
  return Object.entries({ ...fields, ...(properties as Record<string, unknown> | undefined) })
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");
}

function stepDetail(s: Step, segments: Map<string, string>): string {
  const c = s.config ?? {};
  switch (s.type) {
    case "send_email":
      return truncate(String(c.subject ?? ""));
    case "delay":
      return String(c.duration ?? "");
    case "condition":
      return truncate(condition(c as AutomationCondition));
    case "add_to_segment": {
      const id = String(c.segment_id ?? "");
      const name = segments.get(id);
      return name ? `${name} (${id})` : id;
    }
    case "contact_update":
      return truncate(changes(c));
    default:
      return "";
  }
}

/** One row per step; a condition's branches follow it as indented Yes and No rows. */
function stepRows(steps: Step[], segments: Map<string, string>, depth = 0): string[][] {
  const pad = "  ".repeat(depth);
  const branch = (label: string, list: Step[]) => [
    [`${pad}  ${label}`, "", list.length ? "" : "Ends the run"],
    ...stepRows(list, segments, depth + 2),
  ];
  return steps.flatMap((s) => [
    [pad + s.key, s.type, stepDetail(s, segments)],
    ...(s.branches ? [...branch("Yes", s.branches.condition_met), ...branch("No", s.branches.condition_not_met)] : []),
  ]);
}

function hasStep(steps: Step[], type: string): boolean {
  return steps.some((s) => s.type === type || (s.branches && (hasStep(s.branches.condition_met, type) || hasStep(s.branches.condition_not_met, type))));
}

function automationDetails(a: Automation, segments: Map<string, string>): string {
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
    text += "\n\n" + table(["STEP", "TYPE", "DETAIL"], stepRows(a.steps as Step[], segments));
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

/** `is_pro: Yes, has_card: No`: the branch each condition took, or `-`. */
function branches(r: AutomationRun): string {
  const taken = (r.steps ?? []).filter((s) => s.branch).map((s) => `${s.key}: ${s.branch === "condition_met" ? "Yes" : "No"}`);
  return taken.join(", ") || "-";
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
    const client = ctx.client();
    const a = await client.automations.get(id!);
    // Segment names for add_to_segment steps; their IDs alone if the list cannot be read.
    const segments = new Map<string, string>();
    if (!ctx.json && hasStep(a.steps as Step[], "add_to_segment")) {
      const list = await client.segments.list().catch(() => undefined);
      for (const s of list?.data ?? []) segments.set(s.id, s.name);
    }
    ctx.print(a, () => automationDetails(a, segments));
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
      listTable(list, paging.offset ?? 0, "runs", ["ID", "EMAIL", "STATUS", "STEP", "BRANCH", "STARTED"], (r) => [
        r.id,
        r.email,
        r.status_reason ? `${r.status} (${r.status_reason})` : r.status,
        r.current_step,
        branches(r),
        when(r.started_at),
      ]),
    );
  },
};

const testStep: Command = {
  summary: "Send a test of an automation's email step",
  args: ["<id>", "<step-key>"],
  options: { to: { type: "string", short: "t", multiple: true }, payload: { type: "string" } },
  help: [
    ["-t, --to <address>", "Up to 5 recipients; repeat or separate with commas (required)"],
    ["--payload <json>", "A sample event for the {{ event.<field> }} placeholders, such as '{\"plan\":\"pro\"}'"],
  ],
  notes: `The step may be in any branch. The test's subject starts with [Test]. It sends real email, so it needs a live API key.

Example:
  postilon automations test-step aut_… welcome --to you@acme.com --payload '{"plan":"pro"}'`,
  async run(ctx, { values, positionals: [id, key] }) {
    const to = listOf(values, "to");
    if (!to) throw new UsageError("--to is required.");
    const payload = jsonObject(values, "payload");
    const res = await ctx.client().automations.testStep(id!, key!, payload ? { to, payload } : { to });
    ctx.print(res, () => `Sent ${res.sent} test${res.sent === 1 ? "" : "s"}: ${res.email_ids.join(", ")}.`);
  },
};

export const automations: Group = {
  summary: "Follow, activate, pause and test automations",
  commands: { list, get, activate, pause, runs, "test-step": testStep },
};
