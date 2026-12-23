import type { CreateDomainParams, DnsRecord, Domain, TrackingDomain, UpdateDomainParams } from "@postilon/node";
import { find, int, onOff, page, pageHelp, pageOptions, str } from "../args.js";
import { UsageError, type Command, type Context, type Group, type Values } from "../context.js";
import { details, listTable, table, when } from "../format.js";

const tlsHelp: [string, string] = ["--tls <opportunistic|enforced>", "enforced: never deliver to servers without TLS (default opportunistic)"];

function tlsOption(values: Values): Domain["tls"] | undefined {
  const v = str(values, "tls");
  if (v !== undefined && v !== "opportunistic" && v !== "enforced") throw new UsageError("--tls takes opportunistic or enforced.");
  return v;
}

/** A `dom_…` ID as is, or the ID of the domain with that name. */
export async function domainId(ctx: Context, nameOrId: string): Promise<string> {
  if (nameOrId.startsWith("dom_")) return nameOrId;
  const name = nameOrId.toLowerCase();
  const client = ctx.client();
  const domain = await find((offset) => client.domains.list({ limit: 1000, offset }), (d) => d.domain_name.toLowerCase() === name);
  if (!domain) throw new Error(`No domain named ${nameOrId} in this workspace.`);
  return domain.id;
}

function records(domain: Domain): string {
  const all: DnsRecord[] = [...domain.dns_records, ...(domain.inbound_record ? [domain.inbound_record] : [])];
  return table(
    ["TYPE", "NAME", "STATUS", "VALUE"],
    all.map((r) => [r.type, r.name, r.required === false ? `${r.status} (recommended)` : r.status, r.priority ? `${r.priority} ${r.value}` : r.value]),
  );
}

function domainDetails(d: Domain): string {
  return (
    details([
      ["ID", d.id],
      ["Domain", d.domain_name],
      ["Status", d.status],
      ["Open tracking", d.open_tracking_enabled ? "on" : "off"],
      ["Click tracking", d.click_tracking_enabled ? "on" : "off"],
      ["TLS", d.tls],
      ["Inbound domain", d.inbound_domain || "off"],
      ["Verified", when(d.verified_at)],
      ["Created", when(d.created_at)],
    ]) +
    "\n\n" +
    records(d)
  );
}

const list: Command = {
  summary: "List domains",
  options: pageOptions,
  help: pageHelp,
  async run(ctx, { values }) {
    const paging = page(values);
    const domains = await ctx.client().domains.list(paging);
    ctx.print(domains, () =>
      listTable(domains, paging.offset ?? 0, "domains", ["ID", "DOMAIN", "STATUS", "INBOUND", "CREATED"], (d) => [
        d.id,
        d.domain_name,
        d.status,
        d.inbound_domain || "-",
        when(d.created_at),
      ]),
    );
  },
};

const get: Command = {
  summary: "Show a domain and its DNS records",
  args: ["<domain>"],
  notes: "<domain> is a name such as acme.com, or an ID (dom_…).",
  async run(ctx, { positionals: [domain] }) {
    const d = await ctx.client().domains.get(await domainId(ctx, domain!));
    ctx.print(d, () => domainDetails(d));
  },
};

const add: Command = {
  summary: "Add a domain to send from",
  args: ["<name>"],
  options: { "return-path": { type: "string" }, tls: { type: "string" } },
  help: [["--return-path <subdomain>", "Subdomain of the return path, such as send (default bounces); fixed once added"], tlsHelp],
  async run(ctx, { values, positionals: [name] }) {
    const params: CreateDomainParams = { domain_name: name! };
    const returnPath = str(values, "return-path");
    if (returnPath) params.custom_return_path = returnPath;
    const tls = tlsOption(values);
    if (tls) params.tls = tls;
    const d = await ctx.client().domains.create(params);
    ctx.print(d, () => `${domainDetails(d)}\n\nAdd these records at your DNS provider, then run: postilon domains verify ${d.domain_name}`);
  },
};

const verify: Command = {
  summary: "Check a domain's DNS records now",
  args: ["<domain>"],
  async run(ctx, { positionals: [domain] }) {
    const result = await ctx.client().domains.verify(await domainId(ctx, domain!));
    const d = result.domain;
    ctx.print(result, () =>
      d.status === "verified"
        ? `${d.domain_name} is verified.\n\n${records(d)}`
        : `${d.domain_name} is not verified yet: some records are not in DNS. DNS changes can take up to a few hours to show.\n\n${records(d)}`,
    );
  },
};

const update: Command = {
  summary: "Change tracking, TLS or inbound email for a domain",
  args: ["<domain>"],
  options: {
    "open-tracking": { type: "string" },
    "click-tracking": { type: "string" },
    tls: { type: "string" },
    "inbound-domain": { type: "string" },
  },
  help: [
    ["--open-tracking <on|off>", "Track opens"],
    ["--click-tracking <on|off>", "Track clicks"],
    tlsHelp,
    ["--inbound-domain <name>", 'Receive email on this domain or a subdomain; "" turns inbound off'],
  ],
  async run(ctx, { values, positionals: [domain] }) {
    const params: UpdateDomainParams = {};
    const open = onOff(values, "open-tracking");
    const click = onOff(values, "click-tracking");
    const tls = tlsOption(values);
    const inbound = str(values, "inbound-domain");
    if (open !== undefined) params.open_tracking_enabled = open;
    if (click !== undefined) params.click_tracking_enabled = click;
    if (tls) params.tls = tls;
    if (inbound !== undefined) params.inbound_domain = inbound;
    if (Object.keys(params).length === 0) throw new UsageError("Pass --open-tracking, --click-tracking, --tls or --inbound-domain.");
    const d = await ctx.client().domains.update(await domainId(ctx, domain!), params);
    ctx.print(d, () => domainDetails(d));
  },
};

const remove: Command = {
  summary: "Remove a domain",
  args: ["<domain>"],
  async run(ctx, { positionals: [domain] }) {
    const id = await domainId(ctx, domain!);
    const res = await ctx.client().domains.delete(id);
    ctx.print(res, () => `Removed ${domain}.`);
  },
};

function trackingDetails(t: TrackingDomain): string {
  return (
    details([
      ["Hostname", t.hostname],
      ["Status", t.status],
      ["Error", t.error],
      ["Checked", when(t.checked_at)],
      ["Created", when(t.created_at)],
    ]) +
    "\n\n" +
    table(["TYPE", "NAME", "VALUE"], [[t.record.type, t.record.name, t.record.value]])
  );
}

const trackingGet: Command = {
  summary: "Show a domain's tracking subdomain",
  args: ["<domain>"],
  async run(ctx, { positionals: [domain] }) {
    const t = await ctx.client().domains.getTracking(await domainId(ctx, domain!));
    ctx.print(t, () =>
      t.hostname === null
        ? `${domain} has no tracking subdomain: tracked links and the open pixel use track.postilon.com.`
        : trackingDetails(t),
    );
  },
};

const trackingSet: Command = {
  summary: "Set a verified domain's tracking subdomain",
  args: ["<domain>", "<subdomain>"],
  notes: `<subdomain> is one label, such as links for links.acme.com. Example:
  postilon domains tracking set acme.com links`,
  async run(ctx, { positionals: [domain, subdomain] }) {
    const t = await ctx.client().domains.setTracking(await domainId(ctx, domain!), { subdomain: subdomain! });
    ctx.print(t, () => `${trackingDetails(t)}\n\nAdd this CNAME at your DNS provider, without a proxy, then run: postilon domains tracking verify ${domain}`);
  },
};

const trackingVerify: Command = {
  summary: "Check the tracking subdomain's CNAME and certificate now",
  args: ["<domain>"],
  async run(ctx, { positionals: [domain] }) {
    const t = await ctx.client().domains.verifyTracking(await domainId(ctx, domain!));
    ctx.print(t, () => trackingDetails(t));
  },
};

const trackingRemove: Command = {
  summary: "Remove the tracking subdomain",
  args: ["<domain>"],
  notes: "New emails go back to track.postilon.com; tracked links in emails already sent through the subdomain stop working.",
  async run(ctx, { positionals: [domain] }) {
    const res = await ctx.client().domains.deleteTracking(await domainId(ctx, domain!));
    ctx.print(res, () => `Removed the tracking subdomain of ${domain}.`);
  },
};

const tracking: Group = {
  summary: "Manage a domain's tracking subdomain",
  commands: { get: trackingGet, set: trackingSet, verify: trackingVerify, remove: trackingRemove },
};

const dmarc: Command = {
  summary: "Show who sends in a domain's name, from its DMARC reports",
  args: ["<domain>"],
  options: { days: { type: "string" } },
  help: [["--days <n>", "7, 30 or 90 (default 30)"]],
  async run(ctx, { values, positionals: [domain] }) {
    const r = await ctx.client().domains.getDmarcReport(await domainId(ctx, domain!), { days: int(values, "days") as 7 | 30 | 90 | undefined });
    ctx.print(r, () => {
      const text = details([
        ["Record", r.record || "none"],
        ["Reports to Postilon", r.reporting ? "yes" : "no"],
        ...(r.reporting ? [] : [["Record to set", `${r.host} TXT ${r.suggested_record}`] as [string, string]]),
        ["Reports", `${r.reports} in ${r.days} days${r.reporters.length ? `, from ${r.reporters.join(", ")}` : ""}`],
        ["Messages", `${r.messages}, ${r.passed} passed DMARC`],
      ]);
      if (!r.sources.length) return text;
      return text + "\n\n" + table(["SENDER", "IPS", "MESSAGES", "PASSED", "SPF", "DKIM"], r.sources.map((x) => [x.name, x.ips, x.messages, x.passed, x.spf, x.dkim].map(String)));
    });
  },
};

export const domains: Group = { summary: "Add, verify and manage sending domains", commands: { list, get, add, verify, update, remove, dmarc, tracking } };
