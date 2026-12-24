import type { Automation, AutomationCondition, AutomationGoal, AutomationRun, AutomationRunStatus } from "@postilon/node";
import { jsonObject, list as listOf, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, listTable, number, table, truncate, when } from "../format.js";
import { pull, push } from "./automation-files.js";

/** A step as the API returns it, loosely typed, so a step type added later still shows. */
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

/** `first_name=Ann, plan=event.plan, trial_ends=null`: properties next to the other fields, variables by name. */
function changes(c: Record<string, unknown> = {}): string {
  const { properties, ...fields } = c;
  const value = (v: unknown) =>
    typeof v === "string" ? v : v !== null && typeof v === "object" && "var" in v ? String((v as { var: unknown }).var) : JSON.stringify(v);
  return Object.entries({ ...fields, ...(properties as Record<string, unknown> | undefined) })
    .map(([k, v]) => `${k}=${value(v)}`)
    .join(", ");
}

/** `Customers (seg_1)`: a segment's or topic's name with its ID, or the ID alone. */
function named(id: unknown, names: Map<string, string>): string {
  const name = names.get(String(id ?? ""));
  return name ? `${name} (${id})` : String(id ?? "");
}

function stepDetail(s: Step, names: Map<string, string>): string {
  const c = s.config ?? {};
  switch (s.type) {
    case "send_email":
      return truncate(String(c.subject ?? ""));
    case "delay":
      return String(c.duration ?? "");
    case "condition":
      return truncate(condition(c as AutomationCondition));
    case "add_to_segment":
      return named(c.segment_id, names);
    case "contact_update":
      return truncate(changes(c));
    case "wait_for_event": {
      const filter = c.filter_rule ? ` if ${condition(c.filter_rule as AutomationCondition)}` : "";
      return truncate(`Wait for ${c.event_name ?? ""} up to ${c.timeout ?? "30 days"}${filter}`);
    }
    case "topic_update":
      return `${c.subscription === "opt_out" ? "Opt out of" : "Opt in to"} ${named(c.topic_id, names)}`;
    case "skip_repeats":
      return c.skip === "always" ? "Skip repeats always" : `Skip repeats for ${c.duration ?? ""}`;
    case "contact_delete":
      return "Delete contact";
    default:
      return "";
  }
}

/** One row per step; a condition's branches follow it as indented Yes and No rows. */
function stepRows(steps: Step[], names: Map<string, string>, depth = 0): string[][] {
  const pad = "  ".repeat(depth);
  const branch = (label: string, list: Step[]) => [
    [`${pad}  ${label}`, "", list.length ? "" : "Ends the run"],
    ...stepRows(list, names, depth + 2),
  ];
  return steps.flatMap((s) => [
    [pad + s.key, s.type, stepDetail(s, names)],
    ...(s.branches ? [...branch("Yes", s.branches.condition_met), ...branch("No", s.branches.condition_not_met)] : []),
  ]);
}

function hasStep(steps: Step[], type: string): boolean {
  return steps.some((s) => s.type === type || (s.branches && (hasStep(s.branches.condition_met, type) || hasStep(s.branches.condition_not_met, type))));
}

/** `order.paid if event.total gt 10`: a goal's or an exit event. */
const eventText = (e: AutomationGoal) => `${e.event_name}${e.filter_rule ? ` if ${condition(e.filter_rule)}` : ""}`;

function automationDetails(a: Automation, names: Map<string, string>): string {
  let text = details([
    ["ID", a.id],
    ["Name", a.name],
    ["Status", a.status],
    ["Trigger", trigger(a)],
    ["Goal", a.goal ? eventText(a.goal) : undefined],
    ["Ends on", a.exit_events?.map(eventText).join("; ")],
    ["Ends when", condition(a.exit_condition ?? undefined)],
    ["Activated", when(a.activated_at)],
    ["Created", when(a.created_at)],
    ["Updated", when(a.updated_at)],
  ]);
  if (a.steps.length) {
    text += "\n\n" + table(["STEP", "TYPE", "DETAIL"], stepRows(a.steps as Step[], names));
  }
  if (a.stats) {
    const s = a.stats;
    text +=
      "\n\n" +
      table(
        ["RUNS", "RUNNING", "COMPLETED", "FAILED", "CANCELED", "SKIPPED", "QUOTA EXCEEDED", "EXITED", "EMAILS"],
        [[s.runs, s.running, s.completed, s.failed, s.canceled, s.skipped, s.quota_exceeded, s.exited, s.emails].map(number)],
      );
    if (a.goal) text += `\n\n${number(s.goal_reached)} of ${number(s.runs)} runs reached the goal.`;
  }
  return text;
}

/** `is_pro: Yes, has_card: No`: the branch each condition took, or `-`. */
function branches(r: AutomationRun): string {
  const taken = (r.steps ?? []).filter((s) => s.branch).map((s) => `${s.key}: ${s.branch === "condition_met" ? "Yes" : "No"}`);
  return taken.join(", ") || "-";
}

/** `wait_payment: received`, `wait_payment: waiting until 2026-12-23 09:00`: each wait for event, or `-`. */
function waits(r: AutomationRun): string {
  const outcome = (s: AutomationRun["steps"][number]) =>
    s.status === "waiting" ? `waiting until ${when(s.until)}` : s.reason === "timed_out" ? "timed out" : (s.reason ?? s.status);
  const waited = (r.steps ?? []).filter((s) => s.type === "wait_for_event").map((s) => `${s.key}: ${outcome(s)}`);
  return waited.join(", ") || "-";
}

/** `retry of run_1`, `retried as run_2`, or `-`. */
function retry(r: AutomationRun): string {
  return [r.retry_of && `retry of ${r.retry_of}`, r.retried_run_id && `retried as ${r.retried_run_id}`].filter(Boolean).join(", ") || "-";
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
    // Segment and topic names for add_to_segment and topic_update steps; their IDs alone if a list cannot be read.
    const names = new Map<string, string>();
    if (!ctx.json && hasStep(a.steps as Step[], "add_to_segment")) {
      const list = await client.segments.list().catch(() => undefined);
      for (const s of list?.data ?? []) names.set(s.id, s.name);
    }
    if (!ctx.json && hasStep(a.steps as Step[], "topic_update")) {
      const list = await client.topics.list().catch(() => undefined);
      for (const t of list?.data ?? []) names.set(t.id, t.name);
    }
    ctx.print(a, () => automationDetails(a, names));
  },
};

const duplicate: Command = {
  summary: "Copy an automation into a new draft",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const a = await ctx.client().automations.duplicate(id!);
    ctx.print(a, () => `Copied ${id} to ${a.id}, a draft.`);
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
  help: [["--status <status>", "running, completed, failed, canceled, skipped, quota_exceeded or exited; repeat or separate with commas"], ...pageHelp],
  async run(ctx, { values, positionals: [id] }) {
    const paging = page(values);
    const status = listOf(values, "status") as AutomationRunStatus[] | undefined;
    const list = await ctx.client().automations.listRuns(id!, { ...paging, status });
    ctx.print(list, () =>
      listTable(list, paging.offset ?? 0, "runs", ["ID", "EMAIL", "STATUS", "STEP", "BRANCH", "WAIT", "RETRY", "STARTED"], (r) => [
        r.id,
        r.email,
        r.status_reason ? `${r.status} (${r.status_reason})` : r.status,
        r.current_step,
        branches(r),
        waits(r),
        retry(r),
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

const retryRun: Command = {
  summary: "Retry a failed or quota_exceeded run",
  args: ["<id>", "<run-id>"],
  notes: `The automation must be active. A failed run starts again from the trigger as a new run, with the same event:
once, within 30 days of failing, and only if it sent no email. A quota_exceeded run goes on at once, when a card
is on file and the month's broadcast emails allow it. It sends real email, so it needs a live API key.`,
  async run(ctx, { positionals: [id, runId] }) {
    const r = await ctx.client().automations.retryRun(id!, runId!);
    ctx.print(r, () => (r.id === runId ? `Retried ${r.id}: it goes on (${r.status}).` : `Retried ${runId} as ${r.id} (${r.status}).`));
  },
};

export const automations: Group = {
  summary: "Follow, activate, pause and test automations, retry runs, and keep them as files",
  commands: { list, get, duplicate, activate, pause, runs, retry: retryRun, "test-step": testStep, pull, push },
};
