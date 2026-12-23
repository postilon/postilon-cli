import type { ApiKey, CreateApiKeyParams } from "@postilon/node";
import { int, list as listOf, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Group, type Values } from "../context.js";
import { details, listTable, number, when } from "../format.js";
import { domainId } from "./domains.js";

// The scope custom and its permissions are newer than the @postilon/node this depends on.
type Permissions = Record<string, "read" | "write">;
type NewScope = CreateApiKeyParams["scope"] | "custom";

const PERMISSIONS = "emails, templates, domains, audience, broadcasts, automations, inboxes, webhooks, suppressions, streams, analytics, logs";

/** `--permissions emails=write,domains=read`. The API checks the names. */
function permissionsOption(values: Values): Permissions | undefined {
  const items = listOf(values, "permissions");
  if (!items) {
    if (values.permissions !== undefined) throw new UsageError("--permissions takes <name>=<read|write>, such as emails=write,domains=read.");
    return undefined;
  }
  const permissions: Permissions = {};
  for (const item of items) {
    const [, name, access] = /^([^=\s]+)\s*=\s*(read|write)$/.exec(item) ?? [];
    if (!name) throw new UsageError(`--permissions takes <name>=<read|write>, such as emails=write,domains=read, not "${item}".`);
    if (Object.hasOwn(permissions, name)) throw new UsageError(`--permissions names ${name} twice.`);
    permissions[name] = access as "read" | "write";
  }
  return permissions;
}

/** `emails: write, domains: read`, undefined for a key without its own permissions. */
function permissionsText(k: ApiKey): string | undefined {
  const { permissions } = k as { permissions?: Permissions };
  return permissions && Object.entries(permissions).map(([name, access]) => `${name}: ${access}`).join(", ");
}

const list: Command = {
  summary: "List API keys (without their secret)",
  options: pageOptions,
  help: pageHelp,
  async run(ctx, { values }) {
    const paging = page(values);
    const keys = await ctx.client().apiKeys.list(paging);
    ctx.print(keys, () =>
      listTable(keys, paging.offset ?? 0, "API keys", ["ID", "NAME", "KEY", "SCOPE", "STATUS", "LAST USED"], (k) => [
        k.id,
        k.name,
        k.key_prefix,
        permissionsText(k) ? `${k.scope} (${permissionsText(k)})` : k.scope,
        k.status ?? "active",
        when(k.last_used_at) || "never",
      ]),
    );
  },
};

const create: Command = {
  summary: "Create an API key",
  args: ["<name>"],
  options: {
    environment: { type: "string" },
    scope: { type: "string" },
    permissions: { type: "string", multiple: true },
    domain: { type: "string" },
    "expires-in-days": { type: "string" },
  },
  help: [
    ["--environment <live|test>", "live sends real mail; test delivers nothing (default live)"],
    ["--scope <scope>", "full_access, sending_access or custom (default full_access)"],
    ["--permissions <name=access>", "What a custom key may use, such as emails=write,domains=read; repeat or separate with commas"],
    ["--domain <domain>", "Only send from this domain (a name or dom_…)"],
    ["--expires-in-days <n>", "Expire after n days (default never)"],
  ],
  notes: `--permissions makes the scope custom. A part of the API you leave out is closed to the key; write includes read.
Names: ${PERMISSIONS}.
Example:
  postilon api-keys create Reporting --permissions emails=read,analytics=read`,
  async run(ctx, { values, positionals: [name] }) {
    const environment = str(values, "environment");
    const permissions = permissionsOption(values);
    const scope = str(values, "scope") ?? (permissions && "custom");
    if (environment !== undefined && environment !== "live" && environment !== "test") throw new UsageError("--environment takes live or test.");
    if (scope !== undefined && scope !== "full_access" && scope !== "sending_access" && scope !== "custom") {
      throw new UsageError("--scope takes full_access, sending_access or custom.");
    }
    if (scope === "custom" && !permissions) throw new UsageError("--scope custom needs --permissions, such as emails=write,domains=read.");
    if (scope !== "custom" && permissions) throw new UsageError("--permissions needs the scope custom: leave out --scope.");
    const domain = str(values, "domain");
    const body: Omit<CreateApiKeyParams, "scope"> & { scope?: NewScope; permissions?: Permissions } = {
      name: name!,
      ...(environment && { environment }),
      ...(scope && { scope }),
      ...(permissions && { permissions }),
      ...(domain && { domain_id: await domainId(ctx, domain) }),
      ...(values["expires-in-days"] !== undefined && { expires_in_days: int(values, "expires-in-days") }),
    };
    const res = await ctx.client().apiKeys.create(body as CreateApiKeyParams);
    const k = res.api_key;
    ctx.print(res, () =>
      details([
        ["ID", k.id],
        ["Name", k.name],
        ["Environment", k.environment],
        ["Scope", k.scope],
        ["Permissions", permissionsText(k)],
        ["Domain", k.domain_id],
        ["Expires", when(k.expires_at)],
      ]) + `\n\n${res.token}\n\nThis is the only time the key is shown. Store it somewhere safe.`,
    );
  },
};

// Pausing keys is newer than the @postilon/node this depends on.
type PausableKey = Omit<ApiKey, "status"> & { status: ApiKey["status"] | "paused" };

const pause: Command = {
  summary: "Stop an API key until it is resumed",
  args: ["<id>"],
  notes: "Requests and SMTP logins with a paused key are refused. If you pause the key this CLI uses, resume it in the dashboard or with another key.",
  async run(ctx, { positionals: [id] }) {
    const k = await ctx.request<PausableKey>("POST", `/v1/api-keys/${encodeURIComponent(id!)}/pause`);
    ctx.print(k, () => (k.status === "paused" ? `Paused ${k.name} (${k.id}). Let it work again with: postilon api-keys resume ${k.id}` : `${k.name} (${k.id}) is already ${k.status}.`));
  },
};

const resume: Command = {
  summary: "Let a paused API key work again",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const k = await ctx.request<PausableKey>("POST", `/v1/api-keys/${encodeURIComponent(id!)}/resume`);
    ctx.print(k, () => (k.status === "active" ? `${k.name} (${k.id}) is active.` : `${k.name} (${k.id}) is ${k.status}, so it cannot be resumed.`));
  },
};

const revoke: Command = {
  summary: "Revoke an API key at once, for good",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const k = await ctx.client().apiKeys.revoke(id!);
    ctx.print(k, () => `Revoked ${k.name} (${k.id}).`);
  },
};

const remove: Command = {
  summary: "Delete an API key",
  args: ["<id>"],
  async run(ctx, { positionals: [id] }) {
    const res = await ctx.client().apiKeys.delete(id!);
    ctx.print(res, () => `Deleted ${id}.`);
  },
};

export const apiKeys: Group = { summary: "Manage API keys (needs a full-access key)", commands: { list, create, pause, resume, revoke, remove } };

export const credits: Command = {
  summary: "Show the credit balance",
  async run(ctx) {
    const c = await ctx.client().credits.get();
    ctx.print(c, () =>
      details([
        ["Balance", `${number(c.credit_balance)} credits`],
        ["Next expiry", c.next_expiry ? `${number(c.next_expiry.credits)} credits on ${when(c.next_expiry.at).slice(0, 10)}` : "none"],
        ["Live sent (24h)", number(c.live_sent_24h)],
      ]) + "\n\nBuy credits in the dashboard under Settings → Billing.",
    );
  },
};
