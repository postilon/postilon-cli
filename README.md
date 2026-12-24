# @postilon/cli

Send email and manage your [Postilon](https://postilon.com) account from the terminal: domains, sent and received email, inboxes, webhooks, templates, suppressions, sending streams, contacts, segments, topics, broadcasts, automations, events, API keys, credits and the audit log. Needs Node.js 18.3 or later. Built on [`@postilon/node`](https://www.npmjs.com/package/@postilon/node).

Full documentation: [postilon.com/docs/cli](https://postilon.com/docs/cli).

## Install

```bash
npm install -g @postilon/cli
```

Or run it once with `npx @postilon/cli <command>`.

## Sign in

```bash
postilon login
```

Paste an API key from the dashboard (**API Keys**). The CLI checks the key, then saves it to `~/.config/postilon/config.json` (or `$XDG_CONFIG_HOME/postilon/config.json`) with permissions that let only you read it. You can also pipe the key in: `echo "$KEY" | postilon login`.

`POSTILON_API_KEY` takes precedence over the saved key, which suits CI. `postilon whoami` shows the key in use, and `postilon logout` deletes the saved one. `POSTILON_API_URL` (or `postilon login --api-url`) points the CLI at another API, such as a local server.

Use a `ps_test_…` key to try things out. Test emails are accepted and reported but never delivered, and they do not count toward your plan.

## Send an email

```bash
postilon send -f "Acme <hello@acme.com>" -t jane@example.com -s "Hello" --text "Hi Jane"

postilon send -f billing@acme.com -t jane@example.com -s "Receipt" \
  --html-file receipt.html --attach invoice.pdf --tag category=receipt

postilon send -f hello@acme.com -t jane@example.com --template tmpl_welcome --var name=Jane
```

`send` also takes `--cc`, `--bcc`, `--reply-to`, `--header "Name: value"`, `--schedule <RFC 3339 time>`, `--stream <name>`, `--expires "in 10 minutes"`, `--digest "comments=30 minutes"`, `--throttle "low-stock=1 day"`, `--language`, `--topic` and `--idempotency-key`. `--var-json 'items=[{"name":"Shirt"}]'` gives a template a list. Repeat `--to`, `--reply-to`, `--var`, `--tag` and `--attach` to give more than one, or list recipients with commas. `postilon emails reschedule <id> <time>` moves a scheduled email to another time.

Emails are sent with a template's published version: `templates update` changes the draft, and `templates publish <id>` makes it the one that is sent. `templates list` and `templates get` show whether a template is a `draft`, `published` or has unpublished changes, and its variables with their type and fallback. `templates duplicate <id>` copies a template into a new draft. `templates create` and `update` take `--alias reset-password`, and the alias works wherever a template ID does, `send --template` included. `domains add <name> --return-path send` chooses the return path's subdomain (default `bounces`).

## Templates in Git

```bash
postilon templates pull                       # save every template's draft in templates/<alias>/
postilon templates preview                    # show the files in a browser, which reloads while you edit
postilon templates push --dry-run             # show what the files would change
postilon templates push --publish             # create and update templates from the files, and publish them
```

Each folder has a `template.json` (name, layout, subject, variables, translations), `content.html`, `content.txt` and, for other languages, `content.<language>.html`. The guide has a GitHub Actions workflow and React Email and MJML: [postilon.com/docs/cli#templates-in-git](https://postilon.com/docs/cli#templates-in-git).

## Audience, broadcasts and automations

```bash
postilon contacts import customers.csv --segment seg_…
postilon contacts create jane@example.com --first-name Jane --property plan=pro

postilon broadcasts create --name "December news" -f "Acme <news@acme.com>" -s "What's new" \
  --segment seg_… --html-file news.html --at 2026-12-24T09:00:00Z

postilon events send --event user.created --email jane@example.com --payload '{"plan":"pro"}'
postilon automations test-step aut_… welcome --to you@acme.com --payload '{"plan":"pro"}'
postilon automations retry aut_… run_…
```

`--property key=value` is typed as the property is defined (`number`, `boolean` or `string`). A broadcast saved without `--send` or `--at` stays a draft. When a scheduled broadcast goes back to draft unsent, `broadcasts list` and `broadcasts get` show why (`card_required`, `contacts_over_limit` or `marketing_limit_reached`). `automations get` shows a condition's branches as indented Yes and No steps, and describes each step, such as `Wait for payment.succeeded up to 3 days`, `Opt in to Product tips (top_…)`, `Skip repeats for 7 days` or `Delete contact`; `automations runs` shows the branch each run took, what it waited for (`received`, `timed out` or `waiting until …`) and its retries. `automations test-step` sends one email step, in any branch, as a `[Test]` email, and `automations retry` retries a failed or `quota_exceeded` run; both need a live key.

## Automations in Git

```bash
postilon automations pull                     # save every automation in automations/<name>/
postilon automations push --dry-run           # show what the files would change
postilon automations push --activate          # also change active automations, and turn on those with status active
```

Each folder has an `automation.json` (name, status, trigger, steps, exit events, exit condition and goal), and the HTML and plain text of each email step as `<step>.html` and `<step>.txt`. `push` needs a live key. Segments and topics are written by name, so the files also work in another workspace: [postilon.com/docs/cli#automations-in-git](https://postilon.com/docs/cli#automations-in-git).

## Commands

| Command | Subcommands |
| --- | --- |
| `login`, `logout`, `whoami` | Save, remove and show the API key |
| `send` | Send an email |
| `emails` | `list`, `get <id>`, `check --html-file <path>` (find broken links and other problems before sending), `validate <email>...` (whether mail to an address is likely to arrive, up to 100 at once; 40 credits each), `reschedule <id> <time>`, `cancel <id>`, `share <id>` (a link that shows it for 48 hours) |
| `domains` | `list`, `get`, `add <name>`, `verify`, `update`, `remove`, `dmarc` (who sends in the domain's name) (take a name such as `acme.com` or a `dom_…` ID) |
| `domains tracking` | `get <domain>`, `set <domain> <subdomain>`, `verify <domain>`, `remove <domain>` |
| `inbound` | `list`, `get <id>`, `raw <id>`, `attachment <id> <index>` |
| `forwarding` | `list`, `add <address> --to <address>` (or `--webhook <id>`; by sender, subject or `--header`, also as `--regex`), `enable <id>`, `disable <id>`, `remove <id>` |
| `inboxes` | `list`, `create <address>`, `remove <inbox>`, `threads <inbox>`, `thread <inbox> <thread-id>`, `reply <inbox> <thread-id>` |
| `webhooks` | `list`, `get`, `add <url>`, `update`, `remove`, `test`, `events`, `deliveries`, `replay <delivery-id>`, `listen <url>` (events to a server on your computer) |
| `templates` | `list`, `get`, `create <name>`, `update`, `publish <id>`, `duplicate <id>`, `remove`, `pull`, `push` |
| `suppressions` | `list`, `add <address>`, `remove <address>` |
| `streams` | `list`, `create <name> [--description <text>]`, `remove <name>` |
| `contacts` | `list`, `get`, `create <email>`, `update`, `remove`, `consents <contact>` (their opt-ins and opt-outs), `add-segment <contact> <segment-id>`, `remove-segment`, `import <file>` (take an address or a contact ID) |
| `segments` | `list`, `create <name>` (`--conditions <json>` for a dynamic one), `remove <id>`, `contacts <id>` |
| `topics` | `list`, `create <name> --default <opt_in\|opt_out>`, `remove <id>` |
| `forms` | `list`, `get <id>`, `create`, `update <id>`, `submissions <id>`, `pause <id>`, `resume <id>` |
| `broadcasts` | `list`, `get`, `create`, `duplicate <id>`, `send <id> [--at <time>]`, `test <id> --to <address>`, `winner <id> <a\|b>`, `cancel`, `recipients` |
| `automations` | `list`, `get`, `duplicate <id>`, `activate`, `pause`, `runs <id>`, `retry <id> <run-id>`, `test-step <id> <step-key> --to <address>`, `pull`, `push` |
| `events` | `send --event <name> --email <address>`, `list` |
| `marketing` | `usage`, `settings`, `update` (`--postal-address`, `--contact-limit 3/7`) |
| `api-keys` | `list`, `create <name>` (`--permissions emails=write,domains=read` for a key that can use only those parts of the API), `pause <id>`, `resume <id>`, `revoke <id>`, `remove <id>` |
| `credits` | Show the plan and the credit balance |
| `audit-log` | Show who changed what (needs a key with the Audit log permission) |

`postilon <command> --help` lists each command's options.

## Scripts

`--json` prints the API's response instead of a table. The CLI exits with `0` on success, `1` on an API or network error (printed to standard error with the API's error code), and `2` on a wrong command line.

```bash
postilon emails list --status bounced --days 1 --json | jq -r '.data[].to[]'
```

## Development

```bash
npm install
npm run build
npm test
```

The tests run the built CLI against a fake `fetch`, so they need no network access and no API key.

## License

MIT, see [LICENSE](./LICENSE).
