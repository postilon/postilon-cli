import type { AuditLogParams } from "@postilon/node";
import { int, page, str } from "../args.js";
import { UsageError, type Command } from "../context.js";
import { listTable, truncate, when } from "../format.js";

const DAYS = [1, 7, 30, 90, 365];

export const auditLog: Command = {
  summary: "Show who changed what in the workspace, newest first",
  options: {
    type: { type: "string" },
    actor: { type: "string" },
    days: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    limit: { type: "string" },
    offset: { type: "string" },
  },
  help: [
    ["--type <type>", "Only actions on this, such as api_key, domain or account (sign-ins)"],
    ["--actor <id>", "Only what this person did, by user ID; api for API keys and connected apps"],
    ["--days <n>", "Only the last 1, 7, 30, 90 or 365 days"],
    ["--from <date>", "Only from this day on, as YYYY-MM-DD in your time zone"],
    ["--to <date>", "Only up to this day, included"],
    ["--limit <n>", "Entries per page (default 50, at most 200)"],
    ["--offset <n>", "Entries to skip"],
  ],
  notes: "Needs a key with Custom permission and Audit log, which an Owner or Admin creates in the dashboard. No other key can read it.",
  async run(ctx, { values }) {
    const days = int(values, "days");
    if (days !== undefined && !DAYS.includes(days)) throw new UsageError("--days takes 1, 7, 30, 90 or 365.");
    const paging = page(values);
    const log = await ctx.client().workspaces.listAuditLog({
      ...paging,
      type: str(values, "type"),
      actor: str(values, "actor"),
      days: days as AuditLogParams["days"],
      ...((values.from !== undefined || values.to !== undefined) && {
        from: str(values, "from"),
        to: str(values, "to"),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    });
    ctx.print(log, () =>
      listTable(log, paging.offset ?? 0, "entries", ["TIME", "WHO", "ACTION", "ON"], (e) => [
        when(e.created_at),
        truncate(e.actor_email || e.actor_name || e.actor_type, 32),
        e.action,
        truncate(e.target_name || e.target_id),
      ]),
    );
  },
};
