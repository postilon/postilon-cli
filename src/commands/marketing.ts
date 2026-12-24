import type { MarketingSettings } from "@postilon/node";
import { str } from "../args.js";
import { UsageError, type Command, type Group } from "../context.js";
import { details, number } from "../format.js";

/** With the limit per contact, which `@postilon/node` 1.27.0 has no type for. */
type Settings = MarketingSettings & { contact_limit: { emails: number; days: number } | null };

const PATH = "/v1/marketing/settings";

const settingsDetails = (s: Settings) =>
  details([
    ["Postal address", s.postal_address || "none"],
    ["Limit per contact", s.contact_limit ? `${s.contact_limit.emails} emails in ${s.contact_limit.days} days` : "none"],
  ]);

const usage: Command = {
  summary: "Show contacts and marketing emails this month against the plan",
  async run(ctx) {
    const u = await ctx.client().marketing.usage();
    const of = (n: number, limit: number) => (limit < 0 ? number(n) : `${number(n)} of ${number(limit)}`);
    ctx.print(u, () =>
      details([
        ["Plan", u.plan],
        ["Contacts", of(u.contacts, u.contacts_limit)],
        ["Segments", of(u.segments, u.segments_limit)],
        ["Emails this month", of(u.emails_this_month, u.emails_limit)],
        ["Automation runs", number(u.automation_runs_this_month)],
        ["Card on file", u.card_saved ? "yes" : "no"],
      ]),
    );
  },
};

const settings: Command = {
  summary: "Show the postal address and the limit per contact",
  async run(ctx) {
    const s = await ctx.request<Settings>("GET", PATH);
    ctx.print(s, () => settingsDetails(s));
  },
};

const update: Command = {
  summary: "Change the postal address or the limit per contact",
  options: { "postal-address": { type: "string" }, "contact-limit": { type: "string" } },
  help: [
    ["--postal-address <text>", "The address every broadcast shows"],
    ["--contact-limit <emails/days>", "The most marketing emails a contact gets, such as 3/7 for 3 in 7 days, or off"],
  ],
  notes: "The limit counts the emails of all broadcasts and automations together: 1 to 100 emails in 1 to 30 days.",
  async run(ctx, { values }) {
    const address = str(values, "postal-address");
    const limit = str(values, "contact-limit");
    const [, emails, days] = /^(\d+)\/(\d+)$/.exec(limit ?? "") ?? [];
    if (limit !== undefined && limit !== "off" && !days) throw new UsageError("--contact-limit takes emails/days, such as 3/7, or off.");
    if (address === undefined && limit === undefined) throw new UsageError("Pass --postal-address or --contact-limit.");
    const s = await ctx.request<Settings>("PUT", PATH, {
      ...(address !== undefined && { postal_address: address }),
      ...(limit !== undefined && { contact_limit: days ? { emails: Number(emails), days: Number(days) } : null }),
    });
    ctx.print(s, () => settingsDetails(s));
  },
};

export const marketing: Group = {
  summary: "Show marketing usage, and set the postal address and the limit per contact",
  commands: { usage, settings, update },
};
