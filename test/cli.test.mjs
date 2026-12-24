// Runs the built CLI (dist) with a fake terminal, a fake fetch and a temporary config folder.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { verifyWebhookSignature } from "@postilon/node";
import { run } from "../dist/cli.js";

const KEY = "ps_test_abc123def456";
const realFetch = globalThis.fetch;
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "postilon-cli-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

/** Replaces fetch with one that records each call and answers with `respond(call)`. */
function mockFetch(respond = () => json(200, {})) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const call = {
      url,
      method: init.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init.headers),
      body: init.body === undefined ? undefined : init.body instanceof FormData ? init.body : JSON.parse(init.body),
    };
    calls.push(call);
    return respond(call);
  };
  return calls;
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const page = (data, extra = {}) => ({ object: "list", data, count: data.length, total: data.length, has_more: false, ...extra });

/** Runs `postilon <argv>`; `env` defaults to a test key and the temporary config folder. */
async function cli(argv, { env = { POSTILON_API_KEY: KEY }, stdin = "", stdinIsTTY = false, secret = "", onInterrupt = () => {} } = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    write: (t) => (stdout += t),
    writeError: (t) => (stderr += t),
    env: { XDG_CONFIG_HOME: dir, ...env },
    cwd: dir,
    stdinIsTTY,
    readStdin: async () => stdin,
    promptSecret: async () => secret,
    onInterrupt,
  });
  return { code, stdout, stderr };
}

describe("help and usage", () => {
  it("lists the commands, a group's commands and a command's options", async () => {
    const root = await cli(["--help"]);
    assert.equal(root.code, 0);
    for (const name of [
      "login", "send", "emails", "domains", "inbound", "inboxes", "webhooks", "templates", "suppressions", "streams",
      "contacts", "segments", "topics", "forms", "forwarding", "broadcasts", "automations", "events", "api-keys", "credits",
    ]) {
      assert.match(root.stdout, new RegExp(`^  ${name} `, "m"));
    }
    assert.match((await cli(["domains"])).stdout, /verify <domain>/);
    assert.match((await cli(["domains"])).stdout, /tracking <command>/);
    assert.match((await cli(["domains", "tracking"])).stdout, /set <domain> <subdomain>/);
    assert.match((await cli(["domains", "tracking", "set", "--help"])).stdout, /Usage: postilon domains tracking set <domain> <subdomain>/);
    assert.match((await cli(["send", "--help"])).stdout, /--html-file <path>/);
    assert.match((await cli(["send", "--help"])).stdout, /--stream <name>/);
    assert.match((await cli(["streams"])).stdout, /create <name>/);
  });

  it("exits with 2 and makes no request on a usage error", async () => {
    const calls = mockFetch();
    for (const argv of [
      ["nope"], ["emails", "nope"], ["emails", "get"], ["emails", "get", "a", "b"], ["send", "--bogus"], ["send", "-t", "jane@example.com"],
      ["domains", "tracking", "nope"], ["domains", "tracking", "set", "acme.com"],
    ]) {
      const res = await cli(argv);
      assert.equal(res.code, 2, argv.join(" "));
      assert.match(res.stderr, /^Error: .*\nSee: postilon /);
    }
    assert.equal(calls.length, 0);
  });
});

describe("API key", () => {
  it("login checks the key from standard input and saves it readable only by its owner", async () => {
    const calls = mockFetch(() => json(200, page([])));
    const res = await cli(["login"], { env: {}, stdin: `${KEY}\n` });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(calls[0].path, "/v1/emails");
    assert.equal(calls[0].query.limit, "1");
    assert.equal(calls[0].headers.get("authorization"), `Bearer ${KEY}`);
    const path = join(dir, "postilon", "config.json");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { api_key: KEY });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.match(res.stdout, /Saved ps_test_abc1… \(test\)/);
    assert.doesNotMatch(res.stdout, /def456/);

    const who = await cli(["whoami"], { env: {} });
    assert.match(who.stdout, /ps_test_abc1…/);
    assert.match(who.stdout, /config\.json/);

    assert.match((await cli(["logout"], { env: {} })).stdout, /Removed/);
    assert.equal(existsSync(path), false);
  });

  it("login prompts on a terminal, keeps --api-url and refuses what is not a key", async () => {
    const calls = mockFetch(() => json(200, page([])));
    const res = await cli(["login", "--api-url", "https://api.staging.postilon.com/"], { env: {}, stdinIsTTY: true, secret: KEY });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(calls[0].url.origin, "https://api.staging.postilon.com");
    const config = JSON.parse(readFileSync(join(dir, "postilon", "config.json"), "utf8"));
    assert.equal(config.api_url, "https://api.staging.postilon.com");

    assert.equal((await cli(["login"], { env: {}, stdin: "hunter2" })).code, 2);
    assert.equal(calls.length, 1);
  });

  it("login saves a key whose permissions leave out emails", async () => {
    mockFetch(() => json(403, { error: { code: "insufficient_scope", message: "This API key has no access to emails." } }));
    const res = await cli(["login"], { env: {}, stdin: KEY });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(existsSync(join(dir, "postilon", "config.json")), true);
  });

  it("does not save a key the API refuses", async () => {
    mockFetch(() => json(401, { error: { code: "invalid_api_key", message: "Invalid API key." } }));
    const res = await cli(["login"], { env: {}, stdin: KEY });
    assert.equal(res.code, 1);
    assert.equal(res.stderr, "Error: Invalid API key. (invalid_api_key, HTTP 401)\n");
    assert.equal(existsSync(join(dir, "postilon", "config.json")), false);
  });

  it("prefers POSTILON_API_KEY and POSTILON_API_URL to the config file", async () => {
    const calls = mockFetch(() => json(200, page([])));
    await cli(["login"], { env: {}, stdin: "ps_live_saved" });
    await cli(["emails", "list"], { env: { POSTILON_API_KEY: KEY, POSTILON_API_URL: "http://localhost:8080" } });
    assert.equal(calls[1].headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(calls[1].url.origin, "http://localhost:8080");
    await cli(["emails", "list"], { env: {} });
    assert.equal(calls[2].headers.get("authorization"), "Bearer ps_live_saved");
  });

  it("says how to add a key when there is none", async () => {
    const res = await cli(["emails", "list"], { env: {} });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /postilon login/);
  });
});

describe("send", () => {
  it("builds the request from the options and files", async () => {
    writeFileSync(join(dir, "body.html"), "<p>Hi {{ name }}</p>");
    writeFileSync(join(dir, "invoice.pdf"), "%PDF-1");
    const calls = mockFetch(() =>
      json(202, { id: "msg_1", status: "queued", from: "hello@acme.com", to: ["jane@example.com", "joe@example.com"], environment: "test" }),
    );
    const res = await cli([
      "send",
      "-f", "Acme <hello@acme.com>",
      "-t", "jane@example.com,joe@example.com",
      "--cc", "cc@example.com",
      "-s", "Receipt",
      "--html-file", "body.html",
      "--text", "Hi",
      "--reply-to", "support@acme.com",
      "--reply-to", "Ops <ops@acme.com>",
      "--var", "name=Jane",
      "--var-json", 'items=[{"name":"Shirt","qty":2}]',
      "--tag", "category=receipt",
      "--header", "X-Entity-Ref-ID: order-123",
      "--attach", "invoice.pdf",
      "--idempotency-key", "order-123",
      "--stream", "receipts",
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "Queued msg_1 to jane@example.com, joe@example.com (test).\n");
    const [call] = calls;
    assert.equal(call.method, "POST");
    assert.equal(call.path, "/v1/emails");
    assert.equal(call.headers.get("idempotency-key"), "order-123");
    assert.deepEqual(call.body, {
      from: "Acme <hello@acme.com>",
      to: ["jane@example.com", "joe@example.com"],
      cc: ["cc@example.com"],
      subject: "Receipt",
      text: "Hi",
      html: "<p>Hi {{ name }}</p>",
      reply_to: "support@acme.com, Ops <ops@acme.com>",
      variables: { name: "Jane", items: [{ name: "Shirt", qty: 2 }] },
      tags: [{ name: "category", value: "receipt" }],
      headers: { "X-Entity-Ref-ID": "order-123" },
      attachments: [{ filename: "invoice.pdf", content_type: "application/pdf", content: Buffer.from("%PDF-1").toString("base64") }],
      stream: "receipts",
    });
  });

  it("reads the body from standard input and prints JSON with --json", async () => {
    const accepted = { id: "msg_2", status: "scheduled", from: "a@acme.com", to: ["b@example.com"], environment: "test", scheduled_at: "2026-11-01T09:00:00Z" };
    const calls = mockFetch(() => json(202, accepted));
    const res = await cli(["send", "-f", "a@acme.com", "-t", "b@example.com", "-s", "Hi", "--text-file", "-", "--schedule", "2026-11-01T09:00:00Z", "--json"], {
      stdin: "From stdin",
    });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), accepted);
    assert.equal(calls[0].body.to, "b@example.com");
    assert.equal(calls[0].body.text, "From stdin");
    assert.equal(calls[0].body.scheduled_at, "2026-11-01T09:00:00Z");
  });

  it("sends the options that limit, collect and track emails", async () => {
    const calls = mockFetch(() => json(202, { id: "msg_1", status: "queued", to: ["b@example.com"], environment: "test" }));
    const base = ["send", "-f", "a@acme.com", "-t", "b@example.com", "--template", "code"];
    const res = await cli([
      ...base, "--expires", "in 10 minutes", "--throttle", "low-stock=1 day", "--throttle-limit", "2", "--language", "pt-BR",
      "--topic", "top_1", "--track-opens", "off", "--track-clicks", "on", "--no-store-content",
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls[0].body, {
      from: "a@acme.com", to: "b@example.com", template_id: "code", expires_at: "in 10 minutes",
      throttle: { key: "low-stock", window: "1 day", limit: 2 }, language: "pt-BR", topic_id: "top_1",
      open_tracking: false, click_tracking: true, store_content: false,
    });
    await cli([...base, "--digest", "post=12=30 minutes"]);
    assert.deepEqual(calls[1].body.digest, { key: "post=12", window: "30 minutes" });
    for (const bad of [["--digest", "comments"], ["--throttle", "=1 day"], ["--throttle-limit", "2"], ["--track-opens", "no"]]) {
      assert.equal((await cli([...base, ...bad])).code, 2, bad.join(" "));
    }
    assert.equal(calls.length, 2);
  });

  it("refuses --html with --html-file and a malformed --var", async () => {
    mockFetch();
    assert.equal((await cli(["send", "-f", "a@acme.com", "-t", "b@example.com", "--html", "x", "--html-file", "y"])).code, 2);
    assert.equal((await cli(["send", "-f", "a@acme.com", "-t", "b@example.com", "--var", "novalue"])).code, 2);
    assert.equal((await cli(["send", "-f", "a@acme.com", "-t", "b@example.com", "--var-json", "items=[1"])).code, 2);
  });
});

describe("emails", () => {
  it("lists with filters as a table, with the next page", async () => {
    const calls = mockFetch(() =>
      json(200, page([{ id: "msg_1", status: "delivered", to: ["jane@example.com"], subject: "Hi", created_at: "2026-10-27T09:14:02Z" }], { total: 30, has_more: true })),
    );
    const res = await cli(["emails", "list", "--status", "delivered", "-q", "jane", "--days", "7", "--limit", "1", "--offset", "10"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls[0].query, { status: "delivered", q: "jane", days: "7", limit: "1", offset: "10" });
    assert.match(res.stdout, /^ID +STATUS +TO +SUBJECT +CREATED\n/);
    assert.match(res.stdout, /msg_1 +delivered +jane@example\.com +Hi +2026-10-27 09:14/);
    assert.match(res.stdout, /11–11 of 30\. Next page: --offset 11/);
  });

  it("lists the events of all emails by cursor", async () => {
    const event = { id: "evt_1", type: "email.bounced", created_at: "2026-12-24T09:00:02Z", workspace_id: "ws_1", data: { email_id: "msg_1", recipient: "jane@example.com" } };
    const feed = { object: "list", data: [event], has_more: true, next_cursor: "c2" };
    const calls = mockFetch(() => json(200, feed));
    const args = ["emails", "events", "--after", "c1", "--type", "email.bounced", "--since", "2026-12-01T00:00:00Z", "--limit", "1"];
    const res = await cli(args);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(calls[0].path, "/v1/emails/events");
    assert.deepEqual(calls[0].query, { after: "c1", type: "email.bounced", since: "2026-12-01T00:00:00Z", limit: "1" });
    assert.match(res.stdout, /2026-12-24 09:00 +email\.bounced +jane@example\.com +msg_1\n\nNext page: --after c2\n$/);
    assert.deepEqual(JSON.parse((await cli([...args, "--json"])).stdout), feed);

    mockFetch(() => json(200, { object: "list", data: [], has_more: false, next_cursor: "c2" }));
    assert.equal((await cli(["emails", "events"])).stdout, "No events.\n");
  });

  it("filters by stream, tag and template", async () => {
    const calls = mockFetch(() => json(200, page([])));
    await cli(["emails", "list", "--stream", "receipts", "--tag", "category:receipt", "--template", "tmpl_1"]);
    assert.deepEqual(calls[0].query, { stream: "receipts", tag: "category:receipt", template_id: "tmpl_1" });
  });

  it("shows an email's expiry, throttle and digest", async () => {
    const email = { id: "msg_1", status: "scheduled", from: "a@acme.com", to: ["b@example.com"], events: [], created_at: "2026-12-23T09:00:00Z" };
    mockFetch(() => json(200, { ...email, expires_at: "2026-12-23T09:10:00Z", throttle: { key: "low-stock", limit: 2, window: "1 day" }, digest: { key: "comments", window: "30 minutes", count: 3 } }));
    const { stdout } = await cli(["emails", "get", "msg_1"]);
    assert.match(stdout, /Expires +2026-12-23 09:10\n?/);
    assert.match(stdout, /Throttle +low-stock, 2 per 1 day\n/);
    assert.match(stdout, /Digest +comments, over 30 minutes: 3 emails in one\n/);
  });

  it("makes a link to an email", async () => {
    const calls = mockFetch(() => json(200, { url: "https://api.postilon.com/t/s/msg_1?signature=x", expires_at: "2026-12-26T09:00:00Z" }));
    const { stdout } = await cli(["emails", "share", "msg_1"]);
    assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/v1/emails/msg_1/share"]);
    assert.match(stdout, /^https:\/\/api\.postilon\.com\/t\/s\/msg_1\?signature=x\n\nAnyone .* until 2026-12-26 09:00 UTC\.\n$/);
  });

  it("checks an email, and exits with 1 on an error only", async () => {
    writeFileSync(join(dir, "body.html"), "<a href='https://acme.com/gone'>Go</a>");
    let issue = { code: "broken_link", severity: "error", message: "https://acme.com/gone answers 404." };
    const calls = mockFetch(() => json(200, { object: "email_check", passed: issue?.severity !== "error", issues: issue ? [issue] : [], links: [] }));
    const failed = await cli(["emails", "check", "-s", "Hi", "--html-file", "body.html"]);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["POST", "/v1/emails/check", { subject: "Hi", html: "<a href='https://acme.com/gone'>Go</a>" }]);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, /error +broken_link +https:\/\/acme\.com\/gone answers 404\./);
    issue = { ...issue, severity: "warning" };
    assert.equal((await cli(["emails", "check", "--text", "Hi"])).code, 0);
    issue = undefined;
    assert.equal((await cli(["emails", "check", "--text", "Hi"])).stdout, "No issues found.\n");
    assert.equal((await cli(["emails", "check"])).code, 2);
  });

  it("validates an address, and exits with 1 when it is undeliverable", async () => {
    let found = { object: "email_validation", email: "ann@acme.com", result: "risky", reason: "disposable", checks: null, credits_used: 40 };
    const calls = mockFetch(() => json(200, found));
    const risky = await cli(["emails", "validate", "ann@acme.com"]);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["POST", "/v1/emails/validate", { email: "ann@acme.com" }]);
    assert.equal(risky.code, 0);
    assert.match(risky.stdout, /Result +risky\nReason +disposable\nCredits used +40/);
    found = { ...found, result: "undeliverable", reason: "mailbox_not_found" };
    assert.equal((await cli(["emails", "validate", "ann@acme.com"])).code, 1);
    assert.equal((await cli(["emails", "validate"])).code, 2);
  });

  it("validates several addresses in one request", async () => {
    const item = (email, result, reason) => ({ object: "email_validation", email, result, reason, checks: null, credits_used: 40 });
    const calls = mockFetch(() => json(200, { object: "list", data: [item("ann@acme.com", "deliverable", null), item("bob@acme.com", "undeliverable", "mailbox_not_found")], credits_used: 80 }));
    const res = await cli(["emails", "validate", "ann@acme.com", "bob@acme.com"]);
    assert.deepEqual([calls[0].path, calls[0].body], ["/v1/emails/validate/batch", { emails: ["ann@acme.com", "bob@acme.com"] }]);
    assert.match(res.stdout, /ann@acme\.com +deliverable +-\nbob@acme\.com +undeliverable +mailbox_not_found\n\nCredits used: 80/);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /1 of 2 addresses is undeliverable/);
  });

  it("lists emails between two days in the local time zone", async () => {
    const calls = mockFetch(() => json(200, { object: "list", data: [], count: 0, total: 0, has_more: false }));
    assert.equal((await cli(["emails", "list", "--from", "2026-12-01", "--to", "2026-12-10"])).code, 0);
    const { from, to, tz } = calls[0].query;
    assert.deepEqual([calls[0].path, from, to, tz], ["/v1/emails", "2026-12-01", "2026-12-10", Intl.DateTimeFormat().resolvedOptions().timeZone]);
  });

  it("shows who sends in a domain's name", async () => {
    const calls = mockFetch(() =>
      json(200, { host: "_dmarc.acme.com", record: "", policy: "", reporting: false, suggested_record: "v=DMARC1; p=none", days: 7, reports: 1, reporters: ["google.com"], first_report_at: null, last_report_at: null, messages: 10, passed: 9, sources: [{ name: "Postilon", postilon: true, ips: 1, messages: 10, passed: 9, dkim: 9, spf: 8, quarantined: 0, rejected: 0 }] }),
    );
    const res = await cli(["domains", "dmarc", "dom_1", "--days", "7"]);
    assert.deepEqual([calls[0].path, calls[0].query], ["/v1/domains/dom_1/dmarc", { days: "7" }]);
    assert.match(res.stdout, /_dmarc\.acme\.com TXT v=DMARC1; p=none/);
    assert.match(res.stdout, /Postilon +1 +10 +9 +8 +9/);
  });

  it("rejects a non-numeric --limit", async () => {
    mockFetch();
    assert.equal((await cli(["emails", "list", "--limit", "ten"])).code, 2);
  });

  it("gets and cancels by ID", async () => {
    const calls = mockFetch((c) =>
      json(200, {
        id: "msg_1",
        status: c.method === "POST" ? "canceled" : "delivered",
        from: "a@acme.com",
        to: ["b@example.com"],
        subject: "Hi",
        environment: "test",
        created_at: "2026-10-27T09:14:02Z",
        events: [{ event_type: "email.delivered", recipient: "b@example.com", occurred_at: "2026-10-27T09:14:05Z" }],
      }),
    );
    const got = await cli(["emails", "get", "msg_1"]);
    assert.match(got.stdout, /Status +delivered/);
    assert.match(got.stdout, /2026-10-27 09:14 +email\.delivered +b@example\.com/);
    const canceled = await cli(["emails", "cancel", "msg_1"]);
    assert.equal(canceled.stdout, "Canceled msg_1.\n");
    assert.equal(calls[1].path, "/v1/emails/msg_1/cancel");
  });

  it("passes a natural-language time through", async () => {
    const calls = mockFetch((c) => json(200, { id: "msg_1", status: "scheduled", scheduled_at: "2026-11-02T10:00:00Z" }));
    assert.equal((await cli(["emails", "reschedule", "msg_1", "in 2 hours"])).code, 0);
    assert.deepEqual(calls[0].body, { scheduled_at: "in 2 hours" });
  });

  it("reschedules a scheduled email", async () => {
    const calls = mockFetch((c) => json(200, { id: "msg_1", status: "scheduled", scheduled_at: c.body.scheduled_at }));
    const res = await cli(["emails", "reschedule", "msg_1", "2026-11-02T09:00:00Z"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "Rescheduled msg_1 for 2026-11-02 09:00 UTC.\n");
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["PATCH", "/v1/emails/msg_1", { scheduled_at: "2026-11-02T09:00:00Z" }]);
    assert.equal((await cli(["emails", "reschedule", "msg_1"])).code, 2);
  });
});

describe("templates", () => {
  const template = {
    id: "tmpl_1",
    name: "Order shipped",
    folder: "Shop",
    subject_template: "Order {{ order_id }}",
    html_template: "<p>{{ total }}</p>",
    text_template: "",
    variables: [
      { key: "name", type: "string", fallback_value: "there" },
      { key: "order_id", type: "string", fallback_value: null },
      { key: "total", type: "number", fallback_value: 0 },
    ],
    status: "published",
    published_at: "2026-12-20T09:00:00Z",
    has_unpublished_versions: true,
    updated_at: "2026-12-20T10:00:00Z",
    created_at: "2026-12-19T09:00:00Z",
  };

  it("shows a template's status and variables", async () => {
    mockFetch((c) => (c.path === "/v1/templates" ? json(200, page([template, { ...template, id: "tmpl_2", folder: null, status: "draft", published_at: null, has_unpublished_versions: false }])) : json(200, template)));
    const list = await cli(["templates", "list"]);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /^ID +NAME +FOLDER +STATUS +SUBJECT +UPDATED\n/);
    assert.match(list.stdout, /tmpl_1 +Order shipped +Shop +published, unpublished changes +Order \{\{ order_id \}\}/);
    assert.match(list.stdout, /tmpl_2 +Order shipped +- +draft +Order/);

    const got = await cli(["templates", "get", "tmpl_1"]);
    assert.match(got.stdout, /Status +published, unpublished changes\n/);
    assert.match(got.stdout, /Published +2026-12-20 09:00\n/);
    assert.match(got.stdout, /Folder +Shop\n/);
    assert.match(got.stdout, /Variables +name \(fallback "there"\), order_id, total \(number, fallback 0\)\n/);
  });

  it("lists one folder, and moves a template to a folder or out of it", async () => {
    const calls = mockFetch((c) => json(200, c.path === "/v1/templates" ? page([template]) : template));
    await cli(["templates", "list", "--folder", "Shop"]);
    assert.deepEqual(calls[0].query, { folder: "Shop" });
    await cli(["templates", "update", "tmpl_1", "--folder", "Billing"]);
    await cli(["templates", "update", "tmpl_1", "--folder", ""]);
    assert.deepEqual([calls[1].body, calls[2].body], [{ folder: "Billing" }, { folder: "" }]);
  });

  it("publishes and duplicates a template", async () => {
    const calls = mockFetch((c) =>
      c.path.endsWith("/duplicate")
        ? json(201, { ...template, id: "tmpl_2", name: "Order shipped (copy)", status: "draft", published_at: null, has_unpublished_versions: false })
        : json(200, { ...template, has_unpublished_versions: false }),
    );
    assert.equal((await cli(["templates", "publish", "tmpl_1"])).stdout, "Published tmpl_1.\n");
    assert.equal((await cli(["templates", "duplicate", "tmpl_1"])).stdout, "Duplicated tmpl_1 as tmpl_2 (Order shipped (copy)).\n");
    assert.deepEqual(calls.map((c) => [c.method, c.path]), [["POST", "/v1/templates/tmpl_1/publish"], ["POST", "/v1/templates/tmpl_1/duplicate"]]);
  });

  it("declares variables on create and update", async () => {
    const calls = mockFetch(() => json(200, template));
    const created = await cli(["templates", "create", "Order shipped", "--variable", "name=there", "--variable", "total:number=19.90", "--variable", "order_id", "--variable", "note:string="]);
    assert.equal(created.code, 0, created.stderr);
    assert.deepEqual(calls[0].body, {
      name: "Order shipped",
      variables: [
        { key: "name", type: "string", fallback_value: "there" },
        { key: "total", type: "number", fallback_value: 19.9 },
        { key: "order_id", type: "string", fallback_value: null },
        { key: "note", type: "string", fallback_value: "" },
      ],
    });
    assert.equal((await cli(["templates", "update", "tmpl_1", "--variable", "count:number", "--variable", "items:list"])).code, 0);
    assert.deepEqual(calls[1].body, { variables: [{ key: "count", type: "number", fallback_value: null }, { key: "items", type: "list", fallback_value: null }] });
    assert.equal((await cli(["templates", "update", "tmpl_1", "--no-variables"])).code, 0);
    assert.deepEqual([calls[2].method, calls[2].path, calls[2].body], ["PATCH", "/v1/templates/tmpl_1", { variables: [] }]);

    for (const bad of [["--variable", "total:date"], ["--variable", "total:number=abc"], ["--variable", "=x"], ["--variable", "a:number:x"], ["--variable", "a:list=x"], ["--variable", "a", "--no-variables"]]) {
      const res = await cli(["templates", "update", "tmpl_1", ...bad]);
      assert.equal(res.code, 2, `${bad.join(" ")}: ${res.stderr}`);
    }
    assert.equal(calls.length, 3);
  });

  it("sets and removes an alias", async () => {
    const calls = mockFetch(() => json(200, { ...template, alias: "order-shipped" }));
    const created = await cli(["templates", "create", "Order shipped", "--alias", "order-shipped"]);
    assert.equal(created.code, 0, created.stderr);
    assert.deepEqual(calls[0].body, { name: "Order shipped", alias: "order-shipped" });
    assert.match(created.stdout, /Alias +order-shipped/);
    assert.equal((await cli(["templates", "update", "order-shipped", "--alias", ""])).code, 0);
    assert.deepEqual([calls[1].method, calls[1].path, calls[1].body], ["PATCH", "/v1/templates/order-shipped", { alias: "" }]);
  });
});

describe("automation files", () => {
  const email = (config) => ({ key: "welcome", type: "send_email", config: { from: "Acme <hi@acme.com>", subject: "Hi", html: "<p>Hi</p>", ...config } });
  const base = { status: "draft", trigger: { type: "event", event_name: "user.created" }, steps: [], exit_events: [], exit_condition: null, goal: null };
  const onboarding = {
    ...base, id: "aut_1", name: "Welcome series!", trigger: { type: "segment", segment_id: "seg_1" }, exit_events: [{ event_name: "order.paid" }],
    exit_condition: { type: "rule", field: "topic.top_1", operator: "eq", value: false },
    steps: [
      email({ text: "Hi", topic_id: "top_1", design: { blocks: [1] }, ab_test: { from: "", subject: "Hello", preview_text: "", html: "<p>Hello</p>", text: "", design: null, metric: "opened", started_at: "2026-12-01T00:00:00Z" } }),
      { key: "set", type: "contact_update", config: { properties: { segment_id: "x" } } },
      {
        key: "is_vip", type: "condition", config: { type: "or", rules: [{ type: "rule", field: "segment.seg_2", operator: "eq", value: true }, { type: "rule", field: "segment.seg_9", operator: "eq", value: true }] },
        branches: { condition_met: [{ ...email({ translations: [{ language: "id", subject: "Halo", html: "<p>Halo</p>" }] }), key: "vip" }], condition_not_met: [] },
      },
    ],
  };
  const segments = [{ id: "seg_1", name: "New customers" }, { id: "seg_2", name: "VIP" }];
  const topics = [{ id: "top_1", name: "Tips" }];

  /** An API with these automations: lists leave out the configs, and `fail(call)` may answer instead. */
  function api(automations, { fail = () => undefined, ids = {} } = {}) {
    const calls = mockFetch((c) => {
      const failed = fail(c);
      if (failed) return failed;
      if (c.path === "/v1/segments") return json(200, page(ids.segments ?? segments));
      if (c.path === "/v1/topics") return json(200, page(ids.topics ?? topics));
      if (c.path === "/v1/automations") return c.method === "GET" ? json(200, page(automations.map((a) => ({ ...a, steps: [] })))) : json(201, { ...base, id: "aut_new", ...c.body });
      return json(200, automations.find((a) => c.path.includes(a.id)) ?? { ...base, id: "aut_new" });
    });
    return () => calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path, c.body]);
  }
  const read = (path) => readFileSync(join(dir, "automations", path), "utf8");
  const write = (path, text) => {
    mkdirSync(join(dir, "automations", path, ".."), { recursive: true });
    writeFileSync(join(dir, "automations", path), typeof text === "string" ? text : JSON.stringify(text));
  };

  it("saves automations as files, which then change nothing", async () => {
    const twins = [{ ...base, id: "aut_2", name: "Twin" }, { ...base, id: "aut_3", name: "Twin" }, { ...base, id: "aut_4", name: "" }];
    const writes = api([onboarding, { ...base, id: "aut_5", name: "Welcome, series" }, ...twins]);
    const pulled = await cli(["automations", "pull"]);
    assert.equal(pulled.code, 0, pulled.stderr);
    assert.match(pulled.stdout, /^welcome-series\nwelcome-series-2\nSkipped aut_2: another automation is also named "Twin".*\nSkipped aut_3.*\nSkipped aut_4: it has no name.*\n2 saved in /);
    const meta = JSON.parse(read("welcome-series/automation.json"));
    assert.deepEqual([meta.trigger, meta.exit_condition.field], [{ type: "segment", segment_id: "New customers" }, "topic.Tips"]);
    assert.deepEqual(meta.steps[0].config, {
      from: "Acme <hi@acme.com>", subject: "Hi", topic_id: "Tips", ab_test: { from: "", subject: "Hello", preview_text: "", metric: "opened" },
    });
    assert.deepEqual(meta.steps[1].config, { properties: { segment_id: "x" } });
    assert.deepEqual(meta.steps[2].config.rules.map((r) => r.field), ["segment.VIP", "segment.seg_9"]);
    assert.deepEqual(["welcome.html", "welcome.txt", "welcome.b.html", "vip.html", "vip.id.html"].map((f) => read(`welcome-series/${f}`)), ["<p>Hi</p>", "Hi", "<p>Hello</p>", "<p>Hi</p>", "<p>Halo</p>"]);
    assert.equal(existsSync(join(dir, "automations/welcome-series/welcome.b.txt")), false);

    const pushed = await cli(["automations", "push"]);
    assert.equal(pushed.stdout, "welcome-series: unchanged\nwelcome-series-2: unchanged\n", pushed.stderr);
    assert.deepEqual(writes(), []);
    assert.match((await cli(["automations", "pull"])).stdout, /^welcome-series\nwelcome-series-2\n/, "the folders stay the same");
  });

  it("sends only the fields that differ, and keeps the visual editor's blocks of HTML that is the same", async () => {
    const writes = api([onboarding]);
    await cli(["automations", "pull"]);
    write("welcome-series/welcome.txt", "Hello");
    write("welcome-series/vip.id.html", "<p>Hai</p>");
    const dry = await cli(["automations", "push", "--dry-run", "--activate"]);
    assert.equal(dry.stdout, "welcome-series: would be updated (steps); it stays a draft, as its status is draft\n", dry.stderr);
    assert.deepEqual(writes(), []);
    assert.equal((await cli(["automations", "push"])).stdout, "welcome-series: updated (steps)\n");
    const [[method, path, body]] = writes();
    assert.deepEqual([method, path, Object.keys(body)], ["PATCH", "/v1/automations/aut_1", ["steps"]]);
    assert.deepEqual([body.steps[0].config.text, body.steps[0].config.design, body.steps[0].config.topic_id], ["Hello", { blocks: [1] }, "top_1"]);
    assert.equal(body.steps[2].branches.condition_met[0].config.translations[0].html, "<p>Hai</p>");
    assert.deepEqual(body.steps[2].config.rules.map((r) => r.field), ["segment.seg_2", "segment.seg_9"]);

    write("welcome-series/welcome.html", "<p>New</p>");
    await cli(["automations", "push"]);
    assert.equal(writes()[1][2].steps[0].config.design, undefined);
  });

  it("creates automations in another workspace, with its own segments and topics", async () => {
    api([{ ...onboarding, steps: onboarding.steps.slice(0, 2) }]);
    await cli(["automations", "pull"]);
    const ids = { segments: [{ id: "seg_live", name: "New customers" }], topics: [{ id: "top_live", name: "Tips" }] };
    let writes = api([], { ids });
    const res = await cli(["automations", "push"]);
    assert.equal(res.stdout, "welcome-series: created\nNew automations are drafts: `postilon automations activate <id>` turns one on, or push with --activate.\n", res.stderr);
    const [[, , body]] = writes();
    assert.deepEqual([body.name, body.trigger.segment_id, body.steps[0].config.topic_id, body.exit_condition.field, body.steps[0].config.ab_test.html], ["Welcome series!", "seg_live", "top_live", "topic.top_live", "<p>Hello</p>"]);

    // Saved as a draft, so it is one here too until its file says otherwise.
    writes = api([], { ids });
    assert.equal((await cli(["automations", "push", "--activate"])).stdout, "welcome-series: created; it stays a draft, as its status is draft\n");
    const meta = JSON.parse(read("welcome-series/automation.json"));
    write("welcome-series/automation.json", { ...meta, status: "active" });
    writes = api([], { ids });
    assert.equal((await cli(["automations", "push", "--activate"])).stdout, "welcome-series: created and activated\n");
    assert.deepEqual(writes().map(([m, p]) => [m, p]), [["POST", "/v1/automations"], ["POST", "/v1/automations/aut_new/activate"]]);

    writes = api([], { ids: { segments: [], topics: [] } });
    const missing = await cli(["automations", "push"]);
    assert.deepEqual([missing.code, missing.stderr], [1, 'Error: welcome-series: there is no segment "New customers".\n']);
    assert.deepEqual(writes(), []);
  });

  it("changes an active automation only with --activate, and puts the old one back when that fails", async () => {
    const active = { ...onboarding, status: "active" };
    let writes = api([active]);
    await cli(["automations", "pull"]);
    assert.equal((await cli(["automations", "push", "--activate"])).stdout, "welcome-series: unchanged\n");
    write("welcome-series/welcome.html", "<p>New</p>");
    assert.match((await cli(["automations", "push", "--dry-run"])).stdout, /would be updated \(steps\); it is active, so this needs --activate/);
    const refused = await cli(["automations", "push"]);
    assert.match(refused.stderr, /welcome-series: active, so nothing was changed. Add --activate to change it./);
    assert.deepEqual([refused.code, writes()], [1, []]);
    assert.equal((await cli(["automations", "push", "--activate"])).stdout, "welcome-series: updated and activated (steps)\n");
    assert.deepEqual(writes().map(([, p]) => p), ["/v1/automations/aut_1/pause", "/v1/automations/aut_1", "/v1/automations/aut_1/activate"]);

    let tries = 0;
    writes = api([active], { fail: (c) => (c.path.endsWith("/activate") && tries++ === 0 ? json(422, { error: { code: "unsubscribe_link_required", message: "No link." } }) : undefined) });
    const failed = await cli(["automations", "push", "--activate"]);
    assert.deepEqual([failed.code, failed.stderr], [1, "Error: welcome-series: No link. (unsubscribe_link_required, HTTP 422)\n"]);
    assert.deepEqual(writes().map(([, p]) => p.replace("/v1/automations/aut_1", "")), ["/pause", "", "/activate", "", "/activate"]);
    assert.deepEqual(writes()[3][2].steps, active.steps);

    writes = api([{ ...onboarding, status: "paused" }]);
    assert.equal((await cli(["automations", "push", "--activate"])).stdout, "welcome-series: updated (steps); it stays paused\n");
    assert.deepEqual(writes().map(([m]) => m), ["PATCH"]);
  });

  it("checks every file before it changes anything", async () => {
    const writes = api([{ ...base, id: "aut_2", name: "Twin" }, { ...base, id: "aut_3", name: "Twin" }]);
    assert.match((await cli(["automations", "push"])).stderr, /No automations in /);
    write("a-new/automation.json", {});
    for (const [text, error] of [
      ["{", /b\/automation.json is not valid JSON/],
      ['{"step":[]}', /unknown field "step"/],
      ['{"status":"on"}', /status is active, draft or paused/],
      ['{"name":"Twin"}', /b: 2 automations are named "Twin"/],
      ['{"name":"a-new"}', /b: a-new has the same name/],
      ['{"steps":[{"type":"delay","config":{"duration":"1 day"}}]}', /b: every step needs a key/],
    ]) {
      write("b/automation.json", text);
      assert.match((await cli(["automations", "push"])).stderr, error);
    }
    assert.deepEqual(writes(), []);
  });
});

describe("template files", () => {
  const base = {
    type: "template", alias: null, folder: null, layout_id: null, design: null, translations: [], variables: [], subject_template: "",
    html_template: "", text_template: "", status: "published", published_at: "2026-12-20T09:00:00Z", has_unpublished_versions: false,
  };
  const brand = { ...base, id: "tmpl_1", type: "layout", alias: "brand", name: "Brand", html_template: "<b>{{ @content }}</b>" };
  const welcome = {
    ...base, id: "tmpl_2", alias: "welcome", name: "Welcome", folder: "Onboarding", layout_id: "tmpl_1", subject_template: "Hi {{ name }}",
    html_template: "<p>Hi</p>", text_template: "Hi", design: { version: 1, blocks: [] },
    variables: [{ key: "name", type: "string", fallback_value: "there" }],
    translations: [{ language: "id", subject_template: "Halo", html_template: "<p>Halo</p>", text_template: "", design: { version: 1, blocks: [1] } }],
  };
  const unnamed = { ...base, id: "tmpl_3", name: "No alias", html_template: "x" };

  /** An API with these templates: creates add one, and changes answer with the template changed. */
  function api(...templates) {
    const calls = mockFetch((c) => {
      if (c.method === "GET") return json(200, page(templates));
      if (c.method === "POST" && c.path === "/v1/templates") return json(201, { ...base, id: "tmpl_new", status: "draft", published_at: null, ...c.body });
      const t = templates.find((t) => c.path.includes(t.id));
      return json(200, { ...base, ...t, ...c.body });
    });
    return () => calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path, c.body]);
  }
  const read = (path) => readFileSync(join(dir, "templates", path), "utf8");
  const write = (path, text) => {
    mkdirSync(join(dir, "templates", path, ".."), { recursive: true });
    writeFileSync(join(dir, "templates", path), text);
  };

  it("saves templates as files, which then change nothing", async () => {
    const writes = api(welcome, brand, unnamed);
    const pulled = await cli(["templates", "pull"]);
    assert.equal(pulled.code, 0, pulled.stderr);
    assert.match(pulled.stdout, /^welcome\nbrand\ntmpl_3\n3 saved in /);
    assert.deepEqual(JSON.parse(read("welcome/template.json")), {
      name: "Welcome", type: "template", folder: "Onboarding", layout_id: "brand", subject_template: "Hi {{ name }}", variables: welcome.variables,
      translations: { id: { subject_template: "Halo" } },
    });
    assert.deepEqual([read("welcome/content.html"), read("welcome/content.txt"), read("welcome/content.id.html")], ["<p>Hi</p>", "Hi", "<p>Halo</p>"]);
    assert.equal(existsSync(join(dir, "templates/welcome/content.id.txt")), false);

    const pushed = await cli(["templates", "push", "--publish"]);
    assert.equal(pushed.stdout, "brand: unchanged\ntmpl_3: unchanged\nwelcome: unchanged\n", pushed.stderr);
    assert.deepEqual(writes(), []);
  });

  it("previews the files in a browser, without a key", async () => {
    write("brand/template.json", JSON.stringify({ type: "layout" }));
    write("brand/content.html", "<html><head></head><body><h1>Acme</h1>{{ @content }}</body></html>");
    write("welcome/template.json", JSON.stringify({
      layout_id: "brand", subject_template: "Hi {{ name }}", variables: [{ key: "name", fallback_value: "there" }], translations: { id: { subject_template: "Halo {{ name }}" } },
    }));
    write("welcome/content.html", '<p>{{ name }}{{#if vip}} VIP{{else}} no{{/if}} {{ plan | "Free" }} {{ order }}</p>{{#each items}}<i>{{ sku }}</i>{{/each}}');
    write("welcome/content.id.html", "<p>Halo</p>");
    write("welcome/content.txt", "Plain <text>");
    let stop;
    let stdout = "";
    const done = run(["templates", "preview", "--port", "0"], {
      write: (t) => (stdout += t), writeError: (t) => (stdout += t), env: { XDG_CONFIG_HOME: dir }, cwd: dir, onInterrupt: (fn) => (stop = fn),
    });
    while (!stop) await new Promise((r) => setTimeout(r, 5));
    const base = stdout.match(/http:\/\/localhost:\d+/)[0];
    const get = async (path) => (await realFetch(base + path)).text();

    const main = await get("/");
    assert.match(main, /<strong>Hi there<\/strong>/);
    assert.ok(main.includes("&lt;h1&gt;Acme&lt;/h1&gt;&lt;p&gt;there VIP Free order&lt;/p&gt;&lt;i&gt;sku&lt;/i&gt;&lt;i&gt;sku&lt;/i&gt;"), main);
    assert.match(await get("/?template=welcome&language=id"), /Halo there<\/strong>[\s\S]*&lt;p&gt;Halo&lt;\/p&gt;/);
    assert.match(await get("/?template=welcome&view=text"), /<pre>Plain &lt;text&gt;<\/pre>/);
    const before = await get("/version");
    write("welcome/content.de.html", "<p>Hallo</p>");
    assert.notEqual(await get("/version"), before);
    write("welcome/template.json", "{");
    assert.match(await get("/"), /welcome\/template.json is not valid JSON/);
    stop();
    assert.equal(await done, 0);
    assert.equal((await cli(["templates", "preview", "--dir", "none"])).code, 1);
  });

  it("sends only what differs, and keeps the visual editor's blocks of HTML that is the same", async () => {
    const writes = api(welcome, brand);
    await cli(["templates", "pull"]);
    write("welcome/content.txt", "Hello");
    write("welcome/content.id.txt", "Halo");
    const meta = JSON.parse(read("welcome/template.json"));
    write("welcome/template.json", JSON.stringify({ ...meta, layout_id: null, variables: ["name"] }));

    const dry = await cli(["templates", "push", "--dry-run", "--publish"]);
    assert.equal(dry.stdout, "brand: unchanged\nwelcome: would be updated and published (text, layout, variables, translations)\n", dry.stderr);
    assert.deepEqual(writes(), []);

    const pushed = await cli(["templates", "push"]);
    assert.equal(pushed.stdout, "brand: unchanged\nwelcome: updated (text, layout, variables, translations)\nEmails use the drafts once they are published: add --publish.\n");
    assert.deepEqual(writes(), [["PATCH", "/v1/templates/tmpl_2", {
      text_template: "Hello", layout_id: null, variables: ["name"],
      translations: [{ language: "id", subject_template: "Halo", html_template: "<p>Halo</p>", text_template: "Halo", design: { version: 1, blocks: [1] } }],
    }]]);

    write("welcome/template.json", JSON.stringify({ folder: null }));
    assert.match((await cli(["templates", "push", "--dry-run"])).stdout, /welcome: would be updated \(text, folder\)/);

    write("welcome/content.html", "<p>New</p>");
    assert.match((await cli(["templates", "push"])).stdout, /New HTML turns this visual template into an HTML one/);
  });

  it("creates templates that are new, layouts first, and publishes them", async () => {
    const writes = api();
    write("a-receipt/content.html", "<p>Thanks</p>");
    write("a-receipt/template.json", JSON.stringify({ subject_template: "Receipt", layout_id: "shell" }));
    write("shell/content.html", "<b>{{ @content }}</b>");
    write("shell/template.json", JSON.stringify({ name: "Shell", type: "layout" }));
    write("components/button.html", "<a>");
    const res = await cli(["templates", "push", "--publish", "--json"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).map((r) => [r.template, r.action, r.published]), [["shell", "created", true], ["a-receipt", "created", true]]);
    assert.deepEqual(writes(), [
      ["POST", "/v1/templates", { name: "Shell", type: "layout", html_template: "<b>{{ @content }}</b>", alias: "shell" }],
      ["POST", "/v1/templates/tmpl_new/publish", undefined],
      ["POST", "/v1/templates", { name: "a-receipt", subject_template: "Receipt", html_template: "<p>Thanks</p>", layout_id: "shell", alias: "a-receipt" }],
      ["POST", "/v1/templates/tmpl_new/publish", undefined],
    ]);
  });

  it("publishes a draft that is waiting, and says which template an error is about", async () => {
    let writes = api({ ...brand, has_unpublished_versions: true });
    await cli(["templates", "pull"]);
    assert.equal((await cli(["templates", "push", "--publish"])).stdout, "brand: published\n");
    assert.deepEqual(writes(), [["POST", "/v1/templates/tmpl_1/publish", undefined]]);

    mockFetch((c) => (c.method === "GET" ? json(200, page([])) : json(400, { error: { code: "validation_error", message: "No." } })));
    const failed = await cli(["templates", "push"]);
    assert.deepEqual([failed.code, failed.stderr], [1, "Error: brand: No. (validation_error, HTTP 400)\n"]);

    writes = api();
    for (const [text, error] of [["{", /brand\/template.json is not valid JSON/], ['{"subject":"x"}', /unknown field "subject"/]]) {
      write("brand/template.json", text);
      assert.match((await cli(["templates", "push"])).stderr, error);
    }
    write("brand/template.json", "{}");
    write("tmpl_gone/content.html", "x");
    assert.match((await cli(["templates", "push"])).stderr, /tmpl_gone: there is no template with this ID/);
    assert.match((await cli(["templates", "push", "--dir", "nowhere"])).stderr, /No templates in /);
    assert.deepEqual(writes(), []);
  });
});

describe("domains", () => {
  const domain = {
    id: "dom_1",
    domain_name: "acme.com",
    status: "pending",
    dns_records: [{ type: "TXT", name: "postilon._domainkey.acme.com", value: "v=DKIM1", purpose: "dkim", status: "pending", required: true }],
    inbound_domain: "",
    created_at: "2026-10-27T09:00:00Z",
  };

  it("finds a domain by name across pages before verifying it", async () => {
    const calls = mockFetch((c) => {
      if (c.path === "/v1/domains" && c.query.offset === "0") return json(200, page([{ ...domain, id: "dom_0", domain_name: "other.com" }], { total: 2, has_more: true }));
      if (c.path === "/v1/domains") return json(200, page([domain]));
      return json(200, { domain, dns_verification: { mode: "pending_dns_propagation" } });
    });
    const res = await cli(["domains", "verify", "ACME.com"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /v1/domains", "GET /v1/domains", "POST /v1/domains/dom_1/verify"]);
    assert.equal(calls[1].query.offset, "1");
    assert.match(res.stdout, /acme\.com is not verified yet/);
    assert.match(res.stdout, /TXT +postilon\._domainkey\.acme\.com +pending +v=DKIM1/);
  });

  it("adds a domain with a return path", async () => {
    const calls = mockFetch(() => json(200, domain));
    assert.equal((await cli(["domains", "add", "acme.com", "--return-path", "send"])).code, 0);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["POST", "/v1/domains", { domain_name: "acme.com", custom_return_path: "send" }]);
    assert.equal((await cli(["domains", "add", "acme.com"])).code, 0);
    assert.deepEqual(calls[1].body, { domain_name: "acme.com" });
  });

  it("says when no domain has that name", async () => {
    mockFetch(() => json(200, page([])));
    const res = await cli(["domains", "get", "nope.com"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /No domain named nope\.com/);
  });

  it("updates tracking and inbound by ID", async () => {
    const calls = mockFetch(() => json(200, domain));
    assert.equal((await cli(["domains", "update", "dom_1", "--open-tracking", "off", "--inbound-domain", ""])).code, 0);
    assert.equal(calls[0].method, "PATCH");
    assert.deepEqual(calls[0].body, { open_tracking_enabled: false, inbound_domain: "" });
    assert.equal((await cli(["domains", "update", "dom_1"])).code, 2);
    assert.equal((await cli(["domains", "update", "dom_1", "--click-tracking", "yes"])).code, 2);
  });

  it("sets TLS when adding and updating, and shows it", async () => {
    const calls = mockFetch(() => json(200, { ...domain, tls: "enforced" }));
    const added = await cli(["domains", "add", "acme.com", "--tls", "enforced"]);
    assert.equal(added.code, 0, added.stderr);
    assert.deepEqual(calls[0].body, { domain_name: "acme.com", tls: "enforced" });
    assert.match(added.stdout, /TLS +enforced/);
    assert.equal((await cli(["domains", "update", "dom_1", "--tls", "opportunistic"])).code, 0);
    assert.deepEqual([calls[1].method, calls[1].path, calls[1].body], ["PATCH", "/v1/domains/dom_1", { tls: "opportunistic" }]);
    const wrong = await cli(["domains", "update", "dom_1", "--tls", "on"]);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /--tls takes opportunistic or enforced/);
    assert.equal(calls.length, 2);
  });
});

describe("inbound", () => {
  it("saves an attachment under its own name, without the path, and never over a file", async () => {
    const calls = mockFetch((c) =>
      c.path.endsWith("/attachments/0")
        ? new Response(new Uint8Array([1, 2, 3]))
        : json(200, { id: "inb_1", attachments: [{ filename: "../../evil.pdf", content_type: "application/pdf", size: 3 }] }),
    );
    const res = await cli(["inbound", "attachment", "inb_1", "0"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual([...readFileSync(join(dir, "evil.pdf"))], [1, 2, 3]);
    assert.equal(calls[1].path, "/v1/inbound/inb_1/attachments/0");

    const again = await cli(["inbound", "attachment", "inb_1", "0"]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);

    assert.equal((await cli(["inbound", "attachment", "inb_1", "0", "-o", "evil.pdf"])).code, 0);
    assert.equal((await cli(["inbound", "attachment", "inb_1", "x"])).code, 2);
  });

  it("prints the raw message", async () => {
    mockFetch(() => new Response("Subject: Hi\r\n\r\nHello"));
    const res = await cli(["inbound", "raw", "inb_1"]);
    assert.equal(res.stdout, "Subject: Hi\r\n\r\nHello");
  });
});

describe("webhooks", () => {
  it("adds an endpoint with events and shows its signing secret", async () => {
    const calls = mockFetch(() =>
      json(201, { id: "wh_1", url: "https://acme.com/hook", description: "", signing_secret: "whsec_x", subscribed_events: ["email.bounced", "email.complained"], is_active: true, created_at: "2026-10-27T09:00:00Z" }),
    );
    const res = await cli(["webhooks", "add", "https://acme.com/hook", "--events", "email.bounced,email.complained"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls[0].body, { url: "https://acme.com/hook", subscribed_events: ["email.bounced", "email.complained"] });
    assert.match(res.stdout, /Signing secret +whsec_x/);
  });

  it("disables an endpoint and lists deliveries of one", async () => {
    const calls = mockFetch((c) => (c.path === "/v1/webhooks/deliveries" ? json(200, page([])) : json(200, { id: "wh_1", subscribed_events: [], is_active: false })));
    await cli(["webhooks", "update", "wh_1", "--disable"]);
    assert.deepEqual(calls[0].body, { is_active: false });
    const res = await cli(["webhooks", "deliveries", "--webhook", "wh_1"]);
    assert.equal(calls[1].query.webhook_id, "wh_1");
    assert.equal(res.stdout, "No deliveries.\n");
  });
});

describe("webhook headers", () => {
  it("adds, replaces and removes headers, and shows their names only", async () => {
    const calls = mockFetch(() => json(200, { id: "wh_1", url: "https://acme.com/hook", subscribed_events: ["*"], header_names: ["Authorization", "X-Team"], is_active: true }));
    const added = await cli(["webhooks", "add", "https://acme.com/hook", "--header", "Authorization: Bearer a:b", "--header", "X-Team: ops"]);
    assert.deepEqual(calls[0].body.headers, { Authorization: "Bearer a:b", "X-Team": "ops" });
    assert.match(added.stdout, /Headers +Authorization, X-Team\n/);
    await cli(["webhooks", "update", "wh_1", "--header", "X-Team: dev", "--remove-header", "Authorization"]);
    assert.deepEqual(calls[1].body, { headers: { "X-Team": "dev", Authorization: null } });
    assert.equal((await cli(["webhooks", "add", "https://acme.com/hook", "--header", "X-Team"])).code, 2);
  });
});

describe("webhook batches", () => {
  it("turns batches on and off, and shows why an endpoint was turned off", async () => {
    const calls = mockFetch(() => json(200, { id: "wh_1", url: "https://acme.com/hook", subscribed_events: ["*"], batch: true, is_active: false, disabled_reason: "Failed for 3 days." }));
    const added = await cli(["webhooks", "add", "https://acme.com/hook", "--batch"]);
    assert.match(added.stdout, /Batches +yes\n/);
    assert.match(added.stdout, /Turned off +Failed for 3 days\.\n?/);
    await cli(["webhooks", "update", "wh_1", "--batch", "off"]);
    assert.deepEqual([calls[0].body, calls[1].body], [{ url: "https://acme.com/hook", batch: true }, { batch: false }]);
    assert.equal((await cli(["webhooks", "update", "wh_1", "--batch", "yes"])).code, 2);
  });
});

describe("forwarding", () => {
  const rule = {
    id: "fwd_1", recipient: "billing@reply.acme.com", from_contains: "@stripe.com", subject_contains: "", forward_to: ["a@acme.com", "b@acme.com"],
    enabled: true, receiving: true, created_at: "2026-12-23T09:00:00Z",
  };

  it("adds, lists, turns off and removes a rule", async () => {
    const calls = mockFetch((c) => json(200, c.method === "GET" ? page([rule, { ...rule, id: "fwd_2", receiving: false }]) : c.method === "DELETE" ? { deleted: true } : rule));
    const added = await cli(["forwarding", "add", "billing@reply.acme.com", "--to", "a@acme.com,b@acme.com", "--from-contains", "@stripe.com"]);
    assert.equal(added.code, 0, added.stderr);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["POST", "/v1/forwarding-rules", { recipient: "billing@reply.acme.com", forward_to: ["a@acme.com", "b@acme.com"], from_contains: "@stripe.com" }]);
    const { stdout } = await cli(["forwarding", "list"]);
    assert.match(stdout, /fwd_1 +billing@reply\.acme\.com +a@acme\.com, b@acme\.com +@stripe\.com +any +any +on\n/);
    assert.match(stdout, /fwd_2 .* not receiving\n/);
    assert.equal((await cli(["forwarding", "disable", "fwd_1"])).stdout, "Disabled fwd_1.\n");
    assert.deepEqual([calls[2].method, calls[2].path, calls[2].body], ["PATCH", "/v1/forwarding-rules/fwd_1", { enabled: false }]);
    assert.equal((await cli(["forwarding", "remove", "fwd_1"])).stdout, "Deleted fwd_1.\n");
    assert.equal((await cli(["forwarding", "add", "billing@reply.acme.com"])).code, 2);
  });
});

describe("forwarding conditions", () => {
  it("adds a rule by header and pattern that goes to a webhook", async () => {
    const rule = {
      id: "fwd_1", recipient: "in@reply.acme.com", from_contains: "", subject_contains: "^invoice", header_name: "List-Id", header_contains: "news", regex: true,
      forward_to: [], webhook_id: "wh_1", enabled: true, receiving: true, created_at: "2026-12-23T09:00:00Z",
    };
    const calls = mockFetch((c) => json(200, c.method === "GET" ? page([rule]) : rule));
    const added = await cli(["forwarding", "add", rule.recipient, "--webhook", "wh_1", "--subject-contains", "^invoice", "--header", "List-Id", "--header-contains", "news", "--regex"]);
    assert.equal(added.code, 0, added.stderr);
    assert.deepEqual(calls[0].body, { recipient: rule.recipient, webhook_id: "wh_1", subject_contains: "^invoice", header_name: "List-Id", header_contains: "news", regex: true });
    assert.match(added.stdout, /Subject matches +\^invoice\nHeader matches +List-Id: news\nWebhook +wh_1\n/);
    assert.match((await cli(["forwarding", "list"])).stdout, /fwd_1 +in@reply\.acme\.com +wh_1 +any +\^invoice +List-Id: news +on\n/);
    assert.equal((await cli(["forwarding", "add", rule.recipient, "--webhook", "wh_1", "--header-contains", "news"])).code, 2);
  });
});

describe("forms", () => {
  const form = {
    id: "frm_1", name: "Newsletter", status: "active", title: "Join", fields: [{ key: "email", required: true }, { key: "first_name", required: false }],
    segment_ids: ["seg_1"], topic_ids: [], double_opt_in: true, url: "https://track.postilon.com/f/frm_1", signups: 1200, pending: 3,
    created_at: "2026-12-23T09:00:00Z", updated_at: "2026-12-23T09:00:00Z",
  };

  it("shows forms and their signups, and pauses one", async () => {
    const signup = { email: "jane@example.com", fields: {}, status: "pending", contact_id: null, submitted_at: "2026-12-23T09:00:00Z", confirmed_at: null };
    const calls = mockFetch((c) => json(200, c.path.endsWith("/submissions") ? page([signup]) : c.path === "/v1/forms" ? page([form]) : form));
    assert.match((await cli(["forms", "list"])).stdout, /frm_1 +Newsletter +active +1,200 +https:/);
    assert.match((await cli(["forms", "get", "frm_1"])).stdout, /Fields +email \(required\), first_name\n/);
    const signups = await cli(["forms", "submissions", "frm_1", "--status", "pending"]);
    assert.deepEqual(calls[2].query, { status: "pending" });
    assert.match(signups.stdout, /jane@example\.com +pending +- +2026-12-23 09:00 +-/);
    assert.equal((await cli(["forms", "pause", "frm_1"])).stdout, "Paused frm_1.\n");
    assert.deepEqual([calls[3].method, calls[3].body], ["PATCH", { status: "paused" }]);
    assert.equal((await cli(["forms", "submissions", "frm_1", "--status", "new"])).code, 2);
  });

  it("creates and changes a form", async () => {
    const calls = mockFetch(() => json(200, form));
    const res = await cli([
      "forms", "create", "--name", "Newsletter", "--title", "Join", "--field", "first_name=First name", "--field", "plan", "--require", "first_name",
      "--segment", "seg_1,seg_2", "--confirm-from", "Acme <news@acme.com>",
    ]);
    assert.equal(res.stdout, "Created frm_1: https://track.postilon.com/f/frm_1\n", res.stderr);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["POST", "/v1/forms", {
      name: "Newsletter", title: "Join", fields: [{ key: "first_name", label: "First name", required: true }, { key: "plan", required: false }],
      segment_ids: ["seg_1", "seg_2"], confirmation: { from: "Acme <news@acme.com>" },
    }]);
    assert.equal((await cli(["forms", "update", "frm_1", "--double-opt-in", "off"])).stdout, "Updated frm_1.\n");
    assert.deepEqual([calls[1].method, calls[1].path, calls[1].body], ["PATCH", "/v1/forms/frm_1", { double_opt_in: false }]);
    for (const args of [["create", "--title", "Join"], ["update", "frm_1"], ["update", "frm_1", "--require", "plan"]]) {
      assert.equal((await cli(["forms", ...args])).code, 2, args.join(" "));
    }
    assert.equal(calls.length, 2);
  });

  it("sets the captcha, the domain and the landing page", async () => {
    const calls = mockFetch(() => json(200, { ...form, domain: "acme.com", check_addresses: true, turnstile: { site_key: "0x4A" } }));
    const file = join(dir, "page.json");
    const landing = { image_url: "https://acme.com/a.png", sections: [{ type: "text", title: "Hi", text: "Hello" }] };
    writeFileSync(file, JSON.stringify(landing));
    writeFileSync(join(dir, "secret"), "0xSECRET\n");
    const res = await cli([
      "forms", "update", "frm_1", "--turnstile-site-key", "0x4A", "--turnstile-secret-key-file", join(dir, "secret"), "--domain", "acme.com",
      "--check-addresses", "on", "--page-file", file,
    ]);
    assert.equal(res.stdout, "Updated frm_1.\n", res.stderr);
    assert.deepEqual(calls[0].body, { domain: "acme.com", check_addresses: true, turnstile: { site_key: "0x4A", secret_key: "0xSECRET" }, page: landing });
    await cli(["forms", "update", "frm_1", "--turnstile-site-key", "", "--domain", ""]);
    assert.deepEqual(calls[1].body, { domain: "", turnstile: { site_key: "" } });
    assert.match((await cli(["forms", "get", "frm_1"])).stdout, /Domain +acme\.com\n[^]*Address check +on\nCaptcha +on\n/);
    writeFileSync(file, "[]");
    assert.equal((await cli(["forms", "update", "frm_1", "--page-file", file])).code, 2);
    assert.equal(calls.length, 3);
  });
});

describe("webhooks listen", () => {
  const payload = JSON.stringify({ id: "evt_1", type: "email.delivered", data: { email_id: "msg_1" } });

  it("sends signed events to the local server until Ctrl+C", async () => {
    let stop;
    const sent = [];
    const answers = [[{ type: "email.delivered", payload }, { type: "email.opened", payload }], []];
    const calls = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "localhost:3000") {
        sent.push({ url: url.href, body: init.body, headers: new Headers(init.headers) });
        if (sent.length === 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
        return new Response("ok", { status: 202 });
      }
      calls.push([init.method, url.pathname, init.body && JSON.parse(init.body)]);
      if (url.pathname.endsWith("/events")) {
        const data = answers.shift();
        if (data.length === 0) stop();
        return json(200, { object: "list", data });
      }
      return json(200, { id: "whl_1" });
    };
    const listen = (...extra) => cli(["webhooks", "listen", "localhost:3000/hook", ...extra], { onInterrupt: (fn) => (stop = fn) });
    const res = await listen("--events", "email.delivered,email.opened");
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls, [
      ["POST", "/v1/webhooks/listeners", { subscribed_events: ["email.delivered", "email.opened"] }],
      ["POST", "/v1/webhooks/listeners/whl_1/events", undefined],
      ["POST", "/v1/webhooks/listeners/whl_1/events", undefined],
      ["DELETE", "/v1/webhooks/listeners/whl_1", undefined],
    ]);
    const secret = res.stderr.match(/Signing secret: (whsec_\w+)/)[1];
    assert.ok(!secret.includes(KEY));
    assert.equal(sent[0].url, "http://localhost:3000/hook");
    assert.equal(sent[0].body, payload);
    assert.equal(sent[0].headers.get("X-Postilon-Event"), "email.delivered");
    assert.ok(verifyWebhookSignature(payload, sent[0].headers.get("X-Postilon-Signature"), secret));
    assert.match(res.stdout, /email\.delivered  evt_1  202 \(\d+ ms\)\n.*email\.opened  evt_1  failed: ECONNREFUSED\n$/);

    answers.push([{ type: "email.delivered", payload }], []);
    const own = await listen("--secret", "whsec_mine", "--json");
    assert.ok(verifyWebhookSignature(payload, sent[2].headers.get("X-Postilon-Signature"), "whsec_mine"));
    assert.equal(JSON.parse(own.stdout).status, 202);
  });

  it("stops when the key is refused and refuses a target that is not a URL", async () => {
    mockFetch(() => json(403, { error: { code: "insufficient_scope", message: "No access." } }));
    const res = await cli(["webhooks", "listen", "localhost:3000"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /No access\. \(insufficient_scope, HTTP 403\)/);
    assert.equal((await cli(["webhooks", "listen", "http://"])).code, 2);
  });
});

describe("streams", () => {
  it("lists, creates and removes streams", async () => {
    const receipts = { name: "receipts", description: "Order receipts", default: false, created_at: "2026-11-05T09:00:00Z" };
    const calls = mockFetch((c) => {
      if (c.method === "GET") return json(200, page([{ name: "transactional", description: "", default: true, created_at: "2026-10-27T09:00:00Z" }, receipts]));
      if (c.method === "POST") return json(201, receipts);
      return json(200, { deleted: true });
    });

    const listed = await cli(["streams", "list"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /^NAME +DESCRIPTION +CREATED\n/);
    assert.match(listed.stdout, /transactional \(default\) +2026-10-27 09:00/);
    assert.match(listed.stdout, /receipts +Order receipts +2026-11-05 09:00/);

    const created = await cli(["streams", "create", "receipts", "--description", "Order receipts"]);
    assert.equal(created.code, 0, created.stderr);
    assert.match(created.stdout, /Created the stream receipts/);
    assert.deepEqual(calls[1].body, { name: "receipts", description: "Order receipts" });
    assert.equal(calls[1].headers.get("authorization"), `Bearer ${KEY}`);

    assert.equal((await cli(["streams", "create", "news"])).code, 0);
    assert.deepEqual(calls[2].body, { name: "news" });

    const deleted = await cli(["streams", "remove", "receipts"]);
    assert.equal(deleted.stdout, "Deleted the stream receipts.\n");
    assert.deepEqual([calls[3].method, calls[3].path], ["DELETE", "/v1/streams/receipts"]);
  });

  it("shows why a stream cannot be deleted", async () => {
    mockFetch(() => json(409, { error: { code: "stream_in_use", message: "An active API key sends in this stream. Revoke or delete it first." } }));
    const res = await cli(["streams", "remove", "receipts"]);
    assert.equal(res.code, 1);
    assert.equal(res.stderr, "Error: An active API key sends in this stream. Revoke or delete it first. (stream_in_use, HTTP 409)\n");
  });
});

describe("suppressions, API keys and credits", () => {
  it("removes a suppression by address", async () => {
    const calls = mockFetch((c) => (c.method === "GET" ? json(200, page([{ id: "sup_1", email_address: "jane@example.com" }])) : json(200, { deleted: true })));
    const res = await cli(["suppressions", "remove", "Jane@example.com"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(calls[1].method, "DELETE");
    assert.equal(calls[1].path, "/v1/suppressions/sup_1");
  });

  it("creates an API key and shows its token once", async () => {
    const calls = mockFetch(() => json(201, { api_key: { id: "key_1", name: "CI", environment: "test", scope: "sending_access" }, token: "ps_test_new" }));
    const res = await cli(["api-keys", "create", "CI", "--environment", "test", "--scope", "sending_access", "--expires-in-days", "30"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(calls[0].path, "/v1/api-keys");
    assert.equal(calls[0].headers.get("authorization"), `Bearer ${KEY}`);
    assert.deepEqual(calls[0].body, { name: "CI", environment: "test", scope: "sending_access", expires_in_days: 30 });
    assert.match(res.stdout, /ps_test_new/);
    assert.equal((await cli(["api-keys", "create", "CI", "--scope", "everything"])).code, 2);
  });

  it("creates an API key with its own permissions and lists them", async () => {
    const permissions = { emails: "write", domains: "read", analytics: "read" };
    const key = { id: "key_2", name: "Reporting", environment: "live", key_prefix: "ps_live_ab", scope: "custom", permissions };
    const calls = mockFetch((c) => (c.method === "GET" ? json(200, page([key])) : json(201, { api_key: key, token: "ps_live_new" })));
    const res = await cli(["api-keys", "create", "Reporting", "--permissions", "emails=write, domains=read", "--permissions", "analytics=read"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls[0].body, { name: "Reporting", scope: "custom", permissions });
    assert.match(res.stdout, /Permissions +emails: write, domains: read, analytics: read/);
    assert.match((await cli(["api-keys", "list"])).stdout, /custom \(emails: write, domains: read, analytics: read\)/);

    const sent = calls.length;
    for (const args of [
      ["--permissions", "emails"],
      ["--permissions", "emails=all"],
      ["--permissions", ""],
      ["--permissions", "emails=read,emails=write"],
      ["--permissions", "emails=read", "--scope", "full_access"],
      ["--scope", "custom"],
    ]) {
      assert.equal((await cli(["api-keys", "create", "Reporting", ...args])).code, 2, args.join(" "));
    }
    assert.equal(calls.length, sent);
  });

  it("pauses and resumes an API key, and says when it cannot", async () => {
    let status = "paused";
    const calls = mockFetch(() => json(200, { id: "key_1", name: "CI", status }));
    assert.match((await cli(["api-keys", "pause", "key_1"])).stdout, /^Paused CI \(key_1\)\. .*postilon api-keys resume key_1\n$/);
    assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/v1/api-keys/key_1/pause"]);
    status = "active";
    assert.equal((await cli(["api-keys", "resume", "key_1"])).stdout, "CI (key_1) is active.\n");
    assert.deepEqual([calls[1].method, calls[1].path], ["POST", "/v1/api-keys/key_1/resume"]);
    status = "revoked";
    assert.equal((await cli(["api-keys", "pause", "key_1"])).stdout, "CI (key_1) is already revoked.\n");
    assert.equal((await cli(["api-keys", "resume", "key_1"])).stdout, "CI (key_1) is revoked, so it cannot be resumed.\n");
    assert.equal((await cli(["api-keys", "pause"])).code, 2);
  });

  it("shows credits and turns API errors into a message", async () => {
    mockFetch(() => json(200, { credit_balance: 12345, next_expiry: null, live_sent_24h: 7 }));
    assert.match((await cli(["credits"])).stdout, /Balance +12,345 credits/);
    const plan = { id: "pro_30k", emails: 30000, used: 1200, resets_at: "2027-01-15T00:00:00Z" };
    mockFetch(() => json(200, { plan, credit_balance: 0, next_expiry: null, live_sent_24h: 7 }));
    assert.match((await cli(["credits"])).stdout, /Plan +pro_30k\n *Emails used +1,200 of 30,000, until 2027-01-15/);

    mockFetch(() => json(403, { error: { code: "insufficient_scope", message: "This key can only send email." } }));
    const res = await cli(["credits"]);
    assert.equal(res.code, 1);
    assert.equal(res.stderr, "Error: This key can only send email. (insufficient_scope, HTTP 403)\n");
  });
});

describe("domain tracking", () => {
  const tracking = {
    domain_id: "dom_1",
    hostname: "links.acme.com",
    status: "pending",
    record: { type: "CNAME", name: "links.acme.com", value: "tracking.postilon.com", required: true },
    available: true,
    checked_at: null,
    created_at: "2026-12-20T09:00:00Z",
  };

  it("sets, verifies and removes the tracking subdomain by ID", async () => {
    const calls = mockFetch((c) => (c.method === "DELETE" ? json(200, { deleted: true }) : json(200, tracking)));
    const set = await cli(["domains", "tracking", "set", "dom_1", "links"]);
    assert.equal(set.code, 0, set.stderr);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["PUT", "/v1/domains/dom_1/tracking", { subdomain: "links" }]);
    assert.match(set.stdout, /CNAME +links\.acme\.com +tracking\.postilon\.com/);
    assert.match(set.stdout, /postilon domains tracking verify dom_1/);

    assert.equal((await cli(["domains", "tracking", "verify", "dom_1"])).code, 0);
    assert.deepEqual([calls[1].method, calls[1].path], ["POST", "/v1/domains/dom_1/tracking/verify"]);

    const removed = await cli(["domains", "tracking", "remove", "dom_1"]);
    assert.equal(removed.stdout, "Removed the tracking subdomain of dom_1.\n");
    assert.deepEqual([calls[2].method, calls[2].path], ["DELETE", "/v1/domains/dom_1/tracking"]);
  });

  it("says when a domain has no tracking subdomain", async () => {
    mockFetch(() => json(200, { hostname: null, available: true }));
    const res = await cli(["domains", "tracking", "get", "dom_1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /dom_1 has no tracking subdomain/);
  });
});

describe("contacts, segments and topics", () => {
  const contact = {
    id: "con_1",
    email: "jane@example.com",
    first_name: "Jane",
    last_name: "",
    unsubscribed: false,
    properties: { plan: "pro", seats: 5 },
    created_at: "2026-12-20T09:00:00Z",
    updated_at: "2026-12-20T09:00:00Z",
  };
  const props = page([
    { id: "prop_1", key: "plan", type: "string", fallback_value: null, created_at: "2026-12-01T09:00:00Z" },
    { id: "prop_2", key: "seats", type: "number", fallback_value: null, created_at: "2026-12-01T09:00:00Z" },
    { id: "prop_3", key: "vip", type: "boolean", fallback_value: null, created_at: "2026-12-01T09:00:00Z" },
  ]);

  it("creates a contact with properties typed as they are defined", async () => {
    const calls = mockFetch((c) => (c.path === "/v1/contact-properties" ? json(200, props) : json(201, contact)));
    const res = await cli([
      "contacts", "create", "jane@example.com", "--first-name", "Jane",
      "--property", "plan=pro", "--property", "seats=5", "--property", "vip=true", "--segment", "seg_1,seg_2",
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(calls[1].body, {
      email: "jane@example.com",
      first_name: "Jane",
      properties: { plan: "pro", seats: 5, vip: true },
      segments: [{ id: "seg_1" }, { id: "seg_2" }],
    });
    assert.match(res.stdout, /Properties +plan=pro, seats=5/);

    assert.equal((await cli(["contacts", "create", "jane@example.com", "--property", "seats=many"])).code, 2);
    await cli(["contacts", "create", "jane@example.com", "--language", "pt-BR"]);
    assert.equal(calls.at(-1).body.language, "pt-BR");
  });

  it("updates, lists and moves a contact between segments", async () => {
    const calls = mockFetch((c) => {
      if (c.path === "/v1/contact-properties") return json(200, props);
      if (c.path === "/v1/contacts") return json(200, page([contact]));
      if (c.path.includes("/segments/")) return json(200, { contact: "jane@example.com", segment_id: "seg_1", member: c.method === "POST" });
      return json(200, contact);
    });
    assert.equal((await cli(["contacts", "update", "jane@example.com", "--unsubscribe", "--property", "plan="])).code, 0);
    assert.deepEqual([calls[1].method, calls[1].path, calls[1].body], ["PATCH", "/v1/contacts/jane%40example.com", { unsubscribed: true, properties: { plan: null } }]);
    assert.equal((await cli(["contacts", "update", "con_1"])).code, 2);

    const listed = await cli(["contacts", "list", "-q", "jane", "--segment", "seg_1"]);
    assert.deepEqual(calls[2].query, { q: "jane", segment_id: "seg_1" });
    assert.match(listed.stdout, /con_1 +jane@example\.com +Jane +yes/);

    assert.equal((await cli(["contacts", "add-segment", "con_1", "seg_1"])).stdout, "Added con_1 to seg_1.\n");
    assert.deepEqual([calls[3].method, calls[3].path], ["POST", "/v1/contacts/con_1/segments/seg_1"]);
    assert.equal((await cli(["contacts", "remove-segment", "con_1", "seg_1"])).stdout, "Removed con_1 from seg_1.\n");
    assert.equal(calls[4].method, "DELETE");
  });

  it("records how a person agreed, and lists the consent records", async () => {
    const record = { subscription: "opt_in", topic_id: null, topic_name: null, source: "api", source_id: "key_1", consent: { place: "Checkout page" }, created_at: "2026-12-23T09:00:00Z" };
    const calls = mockFetch((c) =>
      json(200, c.path.endsWith("/consents") ? page([record, { ...record, subscription: "opt_out", topic_id: "top_1", topic_name: "News", source: "one_click", source_id: undefined, consent: undefined }]) : contact),
    );
    await cli(["contacts", "create", "jane@example.com", "--consent-place", "Checkout page", "--consent-text", "Send me news", "--consent-at", "2026-12-01T09:00:00Z"]);
    assert.deepEqual(calls[0].body.consent, { place: "Checkout page", text: "Send me news", given_at: "2026-12-01T09:00:00Z" });
    await cli(["contacts", "update", "con_1", "--resubscribe", "--consent-place", "Phone"]);
    assert.deepEqual(calls[1].body, { unsubscribed: false, consent: { place: "Phone" } });

    const { stdout } = await cli(["contacts", "consents", "jane@example.com"]);
    assert.equal(calls[2].path, "/v1/contacts/jane%40example.com/consents");
    assert.match(stdout, /2026-12-23 09:00 +opted in +all marketing +api key_1 +Checkout page\n/);
    assert.match(stdout, /opted out +News +one_click +-\n/);
  });

  it("imports a CSV file as multipart form data", async () => {
    writeFileSync(join(dir, "customers.csv"), "email,first_name\njane@example.com,Jane\n");
    const calls = mockFetch(() =>
      json(201, { id: "imp_1", filename: "customers.csv", status: "completed", rows: 1, created: 1, updated: 0, skipped: 0, invalid: 0, suppressed: 0, created_at: "2026-12-20T09:00:00Z" }),
    );
    const res = await cli(["contacts", "import", "customers.csv", "--on-conflict", "skip", "--segment", "seg_1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/v1/contacts/imports"]);
    const form = calls[0].body;
    assert.equal(form.get("on_conflict"), "skip");
    assert.equal(form.get("segments"), JSON.stringify([{ id: "seg_1" }]));
    assert.equal(form.get("file").name, "customers.csv");
    assert.equal(await form.get("file").text(), "email,first_name\njane@example.com,Jane\n");
    assert.match(res.stdout, /Created +1/);
    assert.equal((await cli(["contacts", "import", "customers.csv", "--on-conflict", "replace"])).code, 2);
  });

  it("creates a dynamic segment", async () => {
    const calls = mockFetch(() => json(201, { id: "seg_1", name: "Pro", contact_count: 3 }));
    const conditions = { type: "rule", field: "contact.properties.plan", operator: "eq", value: "pro" };
    const res = await cli(["segments", "create", "Pro", "--conditions", JSON.stringify(conditions)]);
    assert.equal(res.stdout, "Created the segment Pro (seg_1).\n");
    assert.deepEqual(calls[0].body, { name: "Pro", conditions });
    assert.equal((await cli(["segments", "create", "Pro", "--conditions", "plan=pro"])).code, 2);
  });

  it("lists a segment's contacts and creates topics", async () => {
    const calls = mockFetch((c) =>
      c.path === "/v1/topics"
        ? json(201, { id: "top_1", name: "Product updates", description: "", default_subscription: "opt_in", visibility: "public", created_at: "2026-12-20T09:00:00Z" })
        : json(200, page([contact])),
    );
    await cli(["segments", "contacts", "seg_1", "--limit", "10"]);
    assert.deepEqual([calls[0].path, calls[0].query], ["/v1/segments/seg_1/contacts", { limit: "10" }]);

    const created = await cli(["topics", "create", "Product updates", "--default", "opt_in", "--visibility", "public"]);
    assert.equal(created.stdout, "Created the topic Product updates (top_1).\n");
    assert.deepEqual(calls[1].body, { name: "Product updates", default_subscription: "opt_in", visibility: "public" });
    assert.equal((await cli(["topics", "create", "News"])).code, 2);
    assert.equal(calls.length, 2);
  });
});

describe("broadcasts", () => {
  const broadcast = {
    id: "bc_1",
    name: "December news",
    from: "Acme <news@acme.com>",
    reply_to: "",
    subject: "What's new",
    preview_text: "",
    segment_id: "seg_1",
    topic_id: "",
    html: "",
    text: "",
    design: null,
    status: "scheduled",
    status_reason: "",
    scheduled_at: "2026-12-24T09:00:00Z",
    sent_at: null,
    recipients: 0,
    created_at: "2026-12-20T09:00:00Z",
    updated_at: "2026-12-20T09:00:00Z",
  };

  it("creates and schedules a broadcast from an HTML file", async () => {
    writeFileSync(join(dir, "news.html"), '<p>Hi</p><a href="{{ unsubscribe_url }}">Unsubscribe</a>');
    const calls = mockFetch(() => json(201, broadcast));
    const res = await cli([
      "broadcasts", "create", "--name", "December news", "-f", "Acme <news@acme.com>", "-s", "What's new",
      "--segment", "seg_1", "--html-file", "news.html", "--at", "2026-12-24T09:00:00Z",
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "Scheduled bc_1 for 2026-12-24 09:00 UTC.\n");
    assert.deepEqual(calls[0].body, {
      name: "December news",
      from: "Acme <news@acme.com>",
      subject: "What's new",
      segment_id: "seg_1",
      html: '<p>Hi</p><a href="{{ unsubscribe_url }}">Unsubscribe</a>',
      send: true,
      scheduled_at: "2026-12-24T09:00:00Z",
    });
  });

  it("tests a version B, shows both versions and chooses the winner", async () => {
    const stats = { recipients: 10, delivered: 9, opened: 4, machine_opened: 0, clicked: 1, bounced: 1, complained: 0, unsubscribed: 0, failed: 0, canceled: 0 };
    const ab_test = { subject: "B", sample_percent: 30, metric: "clicked", wait_hours: 6, winner_at: "2026-12-24T15:00:00Z", winner: "", stats: { a: stats, b: { ...stats, clicked: 3 } } };
    const calls = mockFetch(() => json(200, { ...broadcast, status: "sending", ab_test, stats }));
    await cli(["broadcasts", "create", "--name", "News", "--ab-subject", "B", "--ab-sample", "30", "--ab-metric", "clicked", "--ab-wait", "6"]);
    assert.deepEqual(calls[0].body, { name: "News", ab_test: { subject: "B", sample_percent: 30, metric: "clicked", wait_hours: 6 } });
    const { stdout } = await cli(["broadcasts", "get", "bc_1"]);
    assert.match(stdout, /A\/B test +30% of the segment, more clicked wins after 6 h; the winner is chosen 2026-12-24 15:00/);
    assert.match(stdout, /\nB +10 +9 +4 +3/);
    assert.equal((await cli(["broadcasts", "winner", "bc_1", "b"])).stdout, "Sending version B of bc_1 to the rest of the segment.\n");
    assert.deepEqual([calls[2].method, calls[2].path, calls[2].body], ["POST", "/v1/broadcasts/bc_1/winner", { winner: "b" }]);
    assert.equal((await cli(["broadcasts", "winner", "bc_1", "e"])).code, 2);
    assert.equal((await cli(["broadcasts", "create", "--ab-metric", "replied"])).code, 2);
  });

  it("tests another sender and shows more versions with how sure the result is", async () => {
    const stats = { recipients: 10, delivered: 9, opened: 4, machine_opened: 0, clicked: 1, bounced: 1, complained: 0, unsubscribed: 0, failed: 0, canceled: 0 };
    const ab_test = {
      from: "Ann <ann@acme.com>", subject: "", sample_percent: 30, metric: "opened", wait_hours: 4, winner: "",
      more_versions: [{ subject: "C" }],
      stats: { a: stats, b: stats, c: { ...stats, opened: 6 } },
      result: { leader: "c", confidence: 61.4, significant: false },
    };
    const calls = mockFetch(() => json(200, { ...broadcast, status: "sending", ab_test, stats }));
    await cli(["broadcasts", "create", "--name", "News", "--ab-from", "Ann <ann@acme.com>"]);
    assert.equal(calls[0].body.ab_test.from, "Ann <ann@acme.com>");
    const { stdout } = await cli(["broadcasts", "get", "bc_1"]);
    assert.match(stdout, /\nC +10 +9 +6 +1/);
    assert.match(stdout, /Version C leads\. It is 61\.4% sure that this is not chance, which is too little/);
    assert.equal((await cli(["broadcasts", "winner", "bc_1", "c"])).stdout, "Sending version C of bc_1 to the rest of the segment.\n");
  });

  it("sends at each contact's usual time, shows what the limit held back, and copies a broadcast", async () => {
    const calls = mockFetch((c) => json(200, c.path.endsWith("/duplicate") ? { ...broadcast, id: "bc_2", status: "draft" } : { ...broadcast, best_time: true, stats: { recipients: 9, delivered: 5, opened: 0, clicked: 0, bounced: 0, complained: 0, unsubscribed: 0, failed: 0, canceled: 0, limited: 4 } }));
    await cli(["broadcasts", "create", "--name", "News", "--best-time"]);
    assert.deepEqual(calls[0].body, { name: "News", best_time: true });
    const { stdout } = await cli(["broadcasts", "get", "bc_1"]);
    assert.match(stdout, /Send time +each contact's usual time\n/);
    assert.match(stdout, /\n4 not sent, because the contact had already got as many marketing emails as your limit allows\.\n$/);
    assert.equal((await cli(["broadcasts", "duplicate", "bc_1"])).stdout, "Copied bc_1 to bc_2, a draft.\n");
    assert.deepEqual([calls[2].method, calls[2].path], ["POST", "/v1/broadcasts/bc_1/duplicate"]);
  });

  it("shows why a broadcast went back to draft unsent", async () => {
    const unsent = { ...broadcast, status: "draft", status_reason: "card_required" };
    mockFetch((c) => (c.path === "/v1/broadcasts" ? json(200, page([unsent])) : json(200, unsent)));
    assert.match((await cli(["broadcasts", "list"])).stdout, /bc_1 +December news +draft \(not sent: card_required\)/);
    const got = await cli(["broadcasts", "get", "bc_1"]);
    assert.match(got.stdout, /Not sent +no card on file/);
  });

  it("tells how many opens the email app made by itself", async () => {
    const stats = { delivered: 9, opened: 3, clicked: 1, bounced: 0, complained: 0, unsubscribed: 0, failed: 0, canceled: 0 };
    mockFetch(() => json(200, { ...broadcast, status: "sent", stats: { ...stats, machine_opened: 2 } }));
    assert.match((await cli(["broadcasts", "get", "bc_1"])).stdout, /2 of the 3 opened were only loaded by the email app/);
    mockFetch(() => json(200, { ...broadcast, status: "sent", stats: { ...stats, machine_opened: 0 } }));
    assert.doesNotMatch((await cli(["broadcasts", "get", "bc_1"])).stdout, /email app/);
  });

  it("sends, tests, cancels and lists recipients", async () => {
    const calls = mockFetch((c) => {
      if (c.path.endsWith("/test")) return json(200, { sent: 2, email_ids: ["msg_1", "msg_2"] });
      if (c.path.endsWith("/cancel")) return json(200, { broadcast: { ...broadcast, status: "canceled" }, canceled_emails: 12 });
      if (c.path.endsWith("/recipients")) return json(200, page([{ email_id: "msg_3", to: "jane@example.com", status: "delivered", sent_at: "2026-12-24T09:00:05Z" }]));
      return json(200, { ...broadcast, status: "sending", scheduled_at: null });
    });
    assert.equal((await cli(["broadcasts", "send", "bc_1"])).stdout, "Sending bc_1: sending.\n");
    assert.deepEqual([calls[0].path, calls[0].body], ["/v1/broadcasts/bc_1/send", {}]);

    assert.equal((await cli(["broadcasts", "test", "bc_1", "--to", "a@acme.com,b@acme.com"])).stdout, "Sent 2 tests: msg_1, msg_2.\n");
    assert.deepEqual(calls[1].body, { to: ["a@acme.com", "b@acme.com"] });
    assert.equal((await cli(["broadcasts", "test", "bc_1"])).code, 2);

    assert.equal((await cli(["broadcasts", "cancel", "bc_1"])).stdout, "Canceled bc_1: stopped 12 queued emails.\n");

    const recipients = await cli(["broadcasts", "recipients", "bc_1", "--status", "delivered"]);
    assert.equal(calls[3].query.status, "delivered");
    assert.match(recipients.stdout, /msg_3 +jane@example\.com +delivered/);
  });
});

describe("automations and events", () => {
  const automation = {
    id: "aut_1",
    name: "Welcome",
    status: "active",
    trigger: { type: "event", event_name: "user.created" },
    steps: [{ key: "welcome", type: "send_email", config: { from: "hello@acme.com", subject: "Welcome" } }],
    activated_at: "2026-12-20T09:00:00Z",
    created_at: "2026-12-20T09:00:00Z",
    updated_at: "2026-12-20T09:00:00Z",
  };

  it("activates an automation and filters its runs", async () => {
    const calls = mockFetch((c) =>
      c.path.endsWith("/runs")
        ? json(200, page([{ id: "run_1", email: "jane@example.com", status: "quota_exceeded", status_reason: "card_required", current_step: "welcome", started_at: "2026-12-20T09:01:00Z" }]))
        : json(200, automation),
    );
    assert.equal((await cli(["automations", "activate", "aut_1"])).stdout, "Activated aut_1: it runs on event user.created.\n");
    assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/v1/automations/aut_1/activate"]);

    const runs = await cli(["automations", "runs", "aut_1", "--status", "running,quota_exceeded"]);
    assert.equal(calls[1].query.status, "running,quota_exceeded");
    assert.match(runs.stdout, /run_1 +jane@example\.com +quota_exceeded \(card_required\) +welcome/);
    assert.equal((await cli(["automations", "list", "--status", "on"])).code, 2);
  });

  it("shows the goal and what ends a run, and copies an automation", async () => {
    const paid = { event_name: "order.paid", filter_rule: { type: "rule", field: "event.total", operator: "gt", value: 10 } };
    const stats = { runs: 9, running: 1, completed: 4, failed: 1, canceled: 2, skipped: 1, quota_exceeded: 0, exited: 3, emails: 5, goal_reached: 2 };
    const rule = { type: "rule", field: "contact.plan", operator: "eq", value: "pro" };
    const calls = mockFetch((c) => json(200, c.method === "POST" ? { ...automation, id: "aut_2", status: "draft" } : { ...automation, goal: paid, exit_events: [{ event_name: "order.refunded" }, paid], exit_condition: rule, stats }));
    const { stdout } = await cli(["automations", "get", "aut_1"]);
    assert.match(stdout, /Goal +order\.paid if event\.total gt 10\nEnds on +order\.refunded; order\.paid if event\.total gt 10\nEnds when +contact\.plan eq "pro"\n/);
    assert.match(stdout, /\n\n2 of 9 runs reached the goal\.\n$/);
    assert.equal((await cli(["automations", "duplicate", "aut_1"])).stdout, "Copied aut_1 to aut_2, a draft.\n");
    assert.equal(calls[1].path, "/v1/automations/aut_1/duplicate");
  });

  it("shows run counts with canceled runs", async () => {
    mockFetch(() => json(200, { ...automation, stats: { runs: 9, running: 1, completed: 4, failed: 1, canceled: 2, skipped: 1, quota_exceeded: 0, exited: 3, emails: 5 } }));
    const res = await cli(["automations", "get", "aut_1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /RUNS +RUNNING +COMPLETED +FAILED +CANCELED +SKIPPED +QUOTA EXCEEDED +EXITED +EMAILS\n9 +1 +4 +1 +2 +1 +0 +3 +5/);
  });

  it("shows branches as a tree, with add to segment and update contact steps", async () => {
    const branched = {
      ...automation,
      steps: [
        { key: "welcome", type: "send_email", config: { from: "hello@acme.com", subject: "Welcome" } },
        {
          key: "is_pro",
          type: "condition",
          config: { type: "and", rules: [{ type: "rule", field: "event.plan", operator: "eq", value: "pro" }, { type: "rule", field: "contact.email", operator: "exists" }] },
          branches: {
            condition_met: [{ key: "join", type: "add_to_segment", config: { segment_id: "seg_1" } }],
            condition_not_met: [
              { key: "wait", type: "delay", config: { duration: "3 days" } },
              { key: "mark", type: "contact_update", config: { unsubscribed: false, properties: { plan: "free", trial_ends: null } } },
              { key: "has_card", type: "condition", config: { type: "rule", field: "contact.card", operator: "eq", value: { var: "event.card" } }, branches: { condition_met: [], condition_not_met: [] } },
            ],
          },
        },
      ],
    };
    const calls = mockFetch((c) => (c.path === "/v1/segments" ? json(200, page([{ id: "seg_1", name: "Customers" }])) : json(200, branched)));
    const res = await cli(["automations", "get", "aut_1"]);
    assert.equal(res.code, 0, res.stderr);
    const steps = res.stdout.slice(res.stdout.indexOf("STEP")).trimEnd().split("\n").map((l) => l.trimEnd());
    assert.deepEqual(steps, [
      "STEP          TYPE            DETAIL",
      "welcome       send_email      Welcome",
      'is_pro        condition       event.plan eq "pro" and contact.email exists',
      "  Yes",
      "    join      add_to_segment  Customers (seg_1)",
      "  No",
      "    wait      delay           3 days",
      "    mark      contact_update  unsubscribed=false, plan=free, trial_ends=null",
      "    has_card  condition       contact.card eq event.card",
      "      Yes                     Ends the run",
      "      No                      Ends the run",
    ]);
    assert.deepEqual(calls.map((c) => c.path), ["/v1/automations/aut_1", "/v1/segments"]);

    await cli(["automations", "get", "aut_1", "--json"]);
    assert.equal(calls.length, 3, "--json needs no segment names");
  });

  it("shows the branch each run took", async () => {
    mockFetch(() =>
      json(200, page([{
        id: "run_1", email: "jane@example.com", status: "completed", current_step: "upgrade", started_at: "2026-12-20T09:01:00Z",
        steps: [
          { key: "is_pro", type: "condition", status: "completed", branch: "condition_not_met" },
          { key: "upgrade", type: "send_email", status: "completed", email_id: "msg_1" },
        ],
      }])),
    );
    const res = await cli(["automations", "runs", "aut_1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /^ID +EMAIL +STATUS +STEP +BRANCH +WAIT +RETRY +STARTED$/m);
    assert.match(res.stdout, /run_1 +jane@example\.com +completed +upgrade +is_pro: No +- +- +2026-12-20 09:01/);
  });

  it("shows wait for event, topic, skip repeats and delete contact steps", async () => {
    const steps = {
      ...automation,
      steps: [
        { key: "once", type: "skip_repeats", config: { skip: "for", duration: "7 days" } },
        { key: "first", type: "skip_repeats", config: { skip: "always" } },
        { key: "wait_payment", type: "wait_for_event", config: { event_name: "payment.succeeded", timeout: "3 days" } },
        { key: "wait_order", type: "wait_for_event", config: { event_name: "order.paid", filter_rule: { type: "rule", field: "event.order_id", operator: "eq", value: { var: "event.order_id" } } } },
        { key: "save_plan", type: "contact_update", config: { first_name: { var: "contact.first_name" }, properties: { plan: { var: "event.plan" } } } },
        { key: "tips_in", type: "topic_update", config: { topic_id: "top_1", subscription: "opt_in" } },
        { key: "tips_out", type: "topic_update", config: { topic_id: "top_2", subscription: "opt_out" } },
        { key: "remove", type: "contact_delete", config: {} },
      ],
    };
    const calls = mockFetch((c) => (c.path === "/v1/topics" ? json(200, page([{ id: "top_1", name: "Product tips" }])) : json(200, steps)));
    const res = await cli(["automations", "get", "aut_1"]);
    assert.equal(res.code, 0, res.stderr);
    const rows = res.stdout.slice(res.stdout.indexOf("STEP")).trimEnd().split("\n").map((l) => l.trimEnd());
    assert.deepEqual(rows, [
      "STEP          TYPE            DETAIL",
      "once          skip_repeats    Skip repeats for 7 days",
      "first         skip_repeats    Skip repeats always",
      "wait_payment  wait_for_event  Wait for payment.succeeded up to 3 days",
      "wait_order    wait_for_event  Wait for order.paid up to 30 days if event.orde…",
      "save_plan     contact_update  first_name=contact.first_name, plan=event.plan",
      "tips_in       topic_update    Opt in to Product tips (top_1)",
      "tips_out      topic_update    Opt out of top_2",
      "remove        contact_delete  Delete contact",
    ]);
    assert.deepEqual(calls.map((c) => c.path), ["/v1/automations/aut_1", "/v1/topics"]);
  });

  it("shows what each run waited for, and its retries", async () => {
    mockFetch(() =>
      json(200, page([
        {
          id: "run_3", email: "jane@example.com", status: "running", current_step: "wait_ship", started_at: "2026-12-20T09:01:00Z", retry_of: "run_1",
          steps: [
            { key: "wait_pay", type: "wait_for_event", status: "completed", reason: "received", event_name: "payment.succeeded" },
            { key: "wait_ship", type: "wait_for_event", status: "waiting", event_name: "order.shipped", until: "2026-12-23T09:01:00Z" },
          ],
        },
        {
          id: "run_2", email: "ann@example.com", status: "completed", current_step: "remind", started_at: "2026-12-19T09:01:00Z",
          steps: [{ key: "wait_pay", type: "wait_for_event", status: "completed", reason: "timed_out", event_name: "payment.succeeded" }],
        },
        { id: "run_1", email: "jane@example.com", status: "failed", status_reason: "topic_not_found", current_step: "tips", started_at: "2026-12-18T09:01:00Z", retried_run_id: "run_3", steps: [] },
      ])),
    );
    const res = await cli(["automations", "runs", "aut_1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /run_3 +jane@example\.com +running +wait_ship +- +wait_pay: received, wait_ship: waiting until 2026-12-23 09:01 +retry of run_1 +2026-12-20 09:01/);
    assert.match(res.stdout, /run_2 +ann@example\.com +completed +remind +- +wait_pay: timed out +- +2026-12-19 09:01/);
    assert.match(res.stdout, /run_1 +jane@example\.com +failed \(topic_not_found\) +tips +- +- +retried as run_3 +2026-12-18 09:01/);
  });

  it("retries a run", async () => {
    const run = { id: "run_2", email: "jane@example.com", status: "running", current_step: "welcome", started_at: "2026-12-20T09:01:00Z", retry_of: "run_1", steps: [] };
    let calls = mockFetch(() => json(200, run));
    let res = await cli(["automations", "retry", "aut_1", "run_1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "Retried run_1 as run_2 (running).\n");
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ["POST", "/v1/automations/aut_1/runs/run_1/retry", undefined]);

    calls = mockFetch(() => json(200, { ...run, id: "run_1", retry_of: undefined }));
    res = await cli(["automations", "retry", "aut_1", "run_1"]);
    assert.equal(res.stdout, "Retried run_1: it goes on (running).\n");

    mockFetch(() => json(422, { error: { code: "validation_error", message: "This run was already retried." } }));
    res = await cli(["automations", "retry", "aut_1", "run_1"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /This run was already retried\./);
    assert.equal((await cli(["automations", "retry", "aut_1"])).code, 2);
    assert.match((await cli(["automations"])).stdout, /retry <id> <run-id>/);
  });

  it("sends a test of a step with a sample payload", async () => {
    const calls = mockFetch(() => json(202, { sent: 1, email_ids: ["msg_1"] }));
    const res = await cli(["automations", "test-step", "aut_1", "upgrade", "--to", "you@acme.com", "--payload", '{"plan":"free"}']);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "Sent 1 test: msg_1.\n");
    assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/v1/automations/aut_1/steps/upgrade/test"]);
    assert.deepEqual(calls[0].body, { to: ["you@acme.com"], payload: { plan: "free" } });

    for (const argv of [
      ["automations", "test-step", "aut_1", "upgrade"],
      ["automations", "test-step", "aut_1", "upgrade", "--to", "you@acme.com", "--payload", "[1]"],
      ["automations", "test-step", "aut_1"],
    ]) {
      assert.equal((await cli(argv)).code, 2, argv.join(" "));
    }
    assert.equal(calls.length, 1);
  });

  it("sends an event with a payload and an idempotency key", async () => {
    const calls = mockFetch(() => json(202, { object: "event", event: "user.created", runs_started: 1 }));
    const res = await cli(["events", "send", "--event", "user.created", "--email", "jane@example.com", "--payload", '{"plan":"pro"}', "--idempotency-key", "signup-1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "Sent user.created: started 1 automation run.\n");
    assert.equal(calls[0].path, "/v1/events/send");
    assert.equal(calls[0].headers.get("idempotency-key"), "signup-1");
    assert.deepEqual(calls[0].body, { event: "user.created", email: "jane@example.com", payload: { plan: "pro" } });

    for (const argv of [
      ["events", "send", "--email", "jane@example.com"],
      ["events", "send", "--event", "x"],
      ["events", "send", "--event", "x", "--email", "a@b.com", "--contact", "con_1"],
      ["events", "send", "--event", "x", "--contact", "con_1", "--payload", "[1]"],
      ["events", "send", "--event", "x", "--contact", "con_1", "--payload", "{nope"],
    ]) {
      assert.equal((await cli(argv)).code, 2, argv.join(" "));
    }
    assert.equal(calls.length, 1);
  });
});

describe("marketing and audit log", () => {
  it("shows usage, and sets the limit per contact and turns it off", async () => {
    const usage = { contacts: 1200, contacts_limit: 5000, segments: 3, segments_limit: -1, emails_this_month: 10, emails_limit: 50000, automation_runs_this_month: 7, card_saved: true, plan: "contacts_5000" };
    const calls = mockFetch((c) => json(200, c.path.endsWith("/usage") ? usage : { postal_address: "1 Road", contact_limit: null, ...c.body }));
    assert.match((await cli(["marketing", "usage"])).stdout, /Contacts +1,200 of 5,000\nSegments +3\n/);
    assert.match((await cli(["marketing", "settings"])).stdout, /Postal address +1 Road\nLimit per contact +none\n/);
    assert.match((await cli(["marketing", "update", "--contact-limit", "3/7"])).stdout, /Limit per contact +3 emails in 7 days\n/);
    await cli(["marketing", "update", "--contact-limit", "off", "--postal-address", "2 Road"]);
    assert.deepEqual(calls.slice(2).map((c) => [c.method, c.path, c.body]), [
      ["PUT", "/v1/marketing/settings", { contact_limit: { emails: 3, days: 7 } }],
      ["PUT", "/v1/marketing/settings", { postal_address: "2 Road", contact_limit: null }],
    ]);
    for (const args of [[], ["--contact-limit", "3"]]) assert.equal((await cli(["marketing", "update", ...args])).code, 2);
  });

  it("lists the audit log", async () => {
    const entry = { id: "aud_1", actor_type: "user", actor_email: "ann@acme.com", action: "api_key.created", target_id: "key_1", target_name: "CI", created_at: "2026-12-24T09:00:00Z" };
    const calls = mockFetch(() => json(200, page([entry, { ...entry, actor_type: "api_key", actor_email: "", actor_name: "Deploy", target_name: "" }])));
    const { stdout } = await cli(["audit-log", "--type", "api_key", "--days", "7", "--limit", "2"]);
    assert.deepEqual([calls[0].path, calls[0].query], ["/v1/workspaces/audit-log", { type: "api_key", days: "7", limit: "2" }]);
    assert.match(stdout, /2026-12-24 09:00 +ann@acme\.com +api_key\.created +CI\n2026-12-24 09:00 +Deploy +api_key\.created +key_1\n/);
    assert.equal((await cli(["audit-log", "--days", "5"])).code, 2);
  });
});

describe("inboxes", () => {
  const inboundMessage = { id: "inb_1", thread_id: "thr_1", direction: "inbound", from: "jane@example.com", to: ["support@in.acme.com"], cc: [], bcc: [], reply_to: [], subject: "Help", message_id: "<a@x>", html: "", text: "My order is late.", attachments: [], read: false, received_at: "2026-12-20T09:00:00Z" };
  const outboundMessage = { ...inboundMessage, id: "msg_1", direction: "outbound", from: "support@in.acme.com", to: ["jane@example.com"], text: "Looking into it.", status: "delivered", received_at: "2026-12-20T09:05:00Z" };

  it("searches threads in folders", async () => {
    const calls = mockFetch(() => json(200, page([])));
    const res = await cli(["inboxes", "threads", "support@in.acme.com", "--folder", "inbox,archive", "--unread", "-q", "order"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(calls[0].path, "/v1/inboxes/support%40in.acme.com/threads/search");
    assert.deepEqual(calls[0].query, { folders: "inbox,archive", read: "false", query: "order" });
    assert.equal(res.stdout, "No threads.\n");
    assert.equal((await cli(["inboxes", "threads", "ibx_1", "--folder", "drafts"])).code, 2);
  });

  it("shows a thread and replies to its latest received message", async () => {
    const calls = mockFetch((c) => {
      if (c.path.endsWith("/emails")) return json(200, page([inboundMessage, outboundMessage]));
      if (c.path.endsWith("/reply")) return json(202, { id: "msg_2", status: "queued", from: "support@in.acme.com", to: ["jane@example.com"], environment: "live", thread_id: "thr_1" });
      return json(200, { object: "inbox_thread", id: "thr_1", subject: "Help", folder: "inbox", labels: [], email_count: 2 });
    });
    const shown = await cli(["inboxes", "thread", "ibx_1", "thr_1"]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /My order is late\.[\s\S]*Looking into it\./);

    const replied = await cli(["inboxes", "reply", "ibx_1", "thr_1", "--text", "Shipped today.", "--reply-all"]);
    assert.equal(replied.code, 0, replied.stderr);
    assert.equal(replied.stdout, "Queued msg_2 to jane@example.com in thr_1.\n");
    const reply = calls.at(-1);
    assert.equal(reply.path, "/v1/inboxes/ibx_1/threads/thr_1/emails/inb_1/reply");
    assert.deepEqual(reply.body, { text: "Shipped today.", reply_all: true });
    assert.equal((await cli(["inboxes", "reply", "ibx_1", "thr_1"])).code, 2);
  });
});
