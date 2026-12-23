import { createHmac } from "node:crypto";
import { PostilonError } from "@postilon/node";
import { list as listOf, str } from "../args.js";
import { UsageError, type Command, type Context } from "../context.js";

const PAUSE_MS = 2_000; // between questions for new events
const RETRY_MS = 5_000; // after one that failed
const TIMEOUT_MS = 8_000; // for the local server, as for an endpoint

interface Listener {
  id: string;
}

interface Event {
  type: string;
  /** The JSON an endpoint gets, as it is signed and sent. */
  payload: string;
}

function target(url: string): string {
  const full = /^https?:\/\//i.test(url) ? url : `http://${url}`;
  if (!URL.canParse(full)) throw new UsageError(`"${url}" is not a URL, such as http://localhost:3000/webhooks.`);
  return full;
}

/** Sends one event as Postilon sends it to an endpoint, and says how it went. */
async function forward(url: string, secret: string, event: Event) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${event.payload}`).digest("hex");
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Postilon-Webhook/1.0",
        "X-Postilon-Event": event.type,
        "X-Postilon-Signature": `t=${t},v1=${v1}`,
      },
      body: event.payload,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.arrayBuffer();
    return { status: res.status, duration_ms: Date.now() - start };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    return { error: e.name === "TimeoutError" ? `no answer within ${TIMEOUT_MS / 1000} seconds` : (e.cause?.code ?? e.cause?.message ?? e.message) };
  }
}

/** Resolves after `ms`, or at once when `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

async function run(ctx: Context, url: string, secret: string, events?: string[]): Promise<void> {
  const stop = new AbortController();
  ctx.io.onInterrupt(() => stop.abort());
  const start = () => ctx.request<Listener>("POST", "/v1/webhooks/listeners", { ...(events && { subscribed_events: events }) });
  let listener = await start();
  const note = (text: string) => ctx.io.writeError(text + "\n");
  note(`Listening for ${events ? events.join(", ") : "every event"}. Sending to ${url}\nSigning secret: ${secret}\nPress Ctrl+C to stop.\n`);

  let failing = false;
  while (!stop.signal.aborted) {
    let taken: Event[];
    try {
      taken = (await ctx.request<{ data: Event[] }>("POST", `/v1/webhooks/listeners/${listener.id}/events`)).data;
      if (failing) note("Connected again.");
      failing = false;
    } catch (err) {
      const status = err instanceof PostilonError ? err.status : 0;
      try {
        // Forgotten after an hour without a question, such as while the computer slept.
        if (status === 404) listener = await start();
        else if (status >= 400 && status < 500 && status !== 429) throw err;
        else {
          if (!failing) note(`Cannot reach Postilon (${(err as Error).message}). Trying again; events of the meantime may be missed.`);
          failing = true;
        }
      } catch (fatal) {
        if (fatal instanceof PostilonError && fatal.status < 500) throw fatal;
      }
      await sleep(RETRY_MS, stop.signal);
      continue;
    }
    for (const event of taken) {
      if (stop.signal.aborted) break;
      const result = await forward(url, secret, event);
      const id = (JSON.parse(event.payload) as { id: string }).id;
      ctx.line(
        ctx.json
          ? JSON.stringify({ type: event.type, id, ...result })
          : `${new Date().toLocaleTimeString("en-GB")}  ${event.type}  ${id}  ${"error" in result ? `failed: ${result.error}` : `${result.status} (${result.duration_ms} ms)`}`,
      );
    }
    if (taken.length === 0) await sleep(PAUSE_MS, stop.signal);
  }
  await ctx.request("DELETE", `/v1/webhooks/listeners/${listener.id}`).catch(() => undefined); // it ends by itself in a minute
}

export const listen: Command = {
  summary: "Send events to a server on this computer while you develop",
  args: ["<url>"],
  options: { events: { type: "string", multiple: true }, secret: { type: "string" } },
  help: [
    ["--events <type>", "Event to send, such as email.bounced; repeat or separate with commas (default: all)"],
    ["--secret <secret>", "Sign with this secret, such as your endpoint's (default: one that stays the same for your API key)"],
  ],
  notes: "Example: postilon webhooks listen localhost:3000/webhooks/postilon --events email.delivered,email.bounced",
  async run(ctx, { values, positionals: [url] }) {
    // The same each time, so it can stay in the app's settings, and the key cannot be read from it.
    const secret = str(values, "secret") ?? `whsec_${createHmac("sha256", ctx.requireKey()).update("postilon webhooks listen").digest("hex").slice(0, 32)}`;
    await run(ctx, target(url!), secret, listOf(values, "events"));
  },
};
