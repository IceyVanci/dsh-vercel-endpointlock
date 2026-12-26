# dsh-vercel-endpointlock

> Shows the **Vercel Token Pass** 5-hour window and monthly credit usage right next to the model
> selector in the DeepSeek Harness (DSH) Web UI: compact two-row progress bars, detail on hover,
> refresh on click. Zero runtime dependencies.

[中文](README.md) · [GitHub](https://github.com/IceyVanci/dsh-vercel-endpointlock) · [Issues](https://github.com/IceyVanci/dsh-vercel-endpointlock/issues)

## Endpoint IP: inspect, list, pin (v0.3.0)

Open **Settings → Vercel 端点 IP** (the same panel is available from the bundle config card).

- **Check all IPs now**: union of A answers from system, 1.1.1.1 / 8.8.8.8 / 223.5.5.5 / 9.9.9.9, then one SNI + certificate-verified TLS handshake per IP (3 s timeout).
- **List**: endpoint IP, reachable/unreachable with error code, TLS handshake time, DNS source (system/public resolver), and an action. The settings panel syncs backend state every 10 seconds and shows the last and next check times.
- **Pin**: enabled only for an IP that checked reachable and when hosts is writable. The IP is checked again; on success it becomes the only IP in the managed `ai-gateway.vercel.sh` hosts block and `lockedIp` is saved.
- **Unpin / restore system DNS**: clears `lockedIp`, removes the managed hosts block, flushes DNS, and (matching the original plugin) turns automatic `writeHosts` off.
- While pinned, periodic checks still include that IP even if DNS no longer returns it; an unreachable lock only raises a warning and is never switched automatically. A lock overrides automatic `writeHosts` fallback.
- **TLS reachability only**: no TPS measurement and no model API call; the TLS handshake time is diagnostic, not a speed score.
- Hosts backup, journal, read-back verification and freeze protection are inherited. Without write permission you can still inspect/list, but pinning is unavailable. Disabling or removing the plugin does not remove a managed hosts block; use unpin first.
- New config field `lockedIp` (empty string or IPv4) persisted by the config editor.

The plugin reads the documented AI Gateway credits endpoint
`GET https://ai-gateway.vercel.sh/v1/credits` (see [AI Gateway REST API](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance)),
reusing the `VERCEL_AI_GATEWAY_API_KEY` already configured in DSH; the browser never sees the key.

## Behaviour

- **Inline bars** left of the model selector (slot `conversation.input.right`):
  - standard Token Pass: two rows, `5h` + `M`, bar length = remaining percentage;
  - Token Pass Plus: only the `M` row (`window: null`);
  - legacy payload (no `granted`, no `window`): only a grey `M` row with the remaining amount, no percentage;
  - loading: two shimmering placeholder rows.
- **Colour** by remaining ratio: `≥50%` green / `20–50%` amber / `<20%` red.
- **Hover / keyboard-focus detail**: plan type, monthly `remaining x%` + `used / granted · remaining`,
  5h window `remaining x%` + `used / limit · remaining`, both reset countdowns, AI Gateway balance
  (detail only) and the timestamp of the data; stale snapshots are marked "may be outdated".
- **Click to refresh**: `POST /vercel-endpointlock/api/refresh`; does not change model selection.
- **Visibility**: only shown when the current session's provider is `vercel-ai-gateway`; the whole
  widget is hidden when no Token Pass is active.
- **Error states**: missing key / 401 invalid key / 403 (usually a Token Pass-only key) / 404 endpoint
  unavailable / 429 too frequent / 5xx / non-JSON / unexpected shape. Network, timeout, 429, 5xx and
  parse/shape failures fall back to the last good snapshot marked "may be outdated"; 401/403/404 do not.
- **Auto refresh** (host side):
  - while running and the turn has used `vercel-ai-gateway`: hard refresh every 30 s;
  - idle after such a turn: one catch-up refresh after 15 s, then an idle heartbeat starting at 2 min
    and doubling up to 24 h;
  - after learning `window.resets_at` / `plan.resets_at`: one more refresh 30 s after the earliest reset;
  - the client only reads the host cache every 15 s.

## API semantics

`GET https://ai-gateway.vercel.sh/v1/credits` with `Authorization: Bearer <standard AI Gateway API key>`.

```json
{
  "balance": "5",
  "token_pass": {
    "granted": "5",
    "remaining": "4.9358979506",
    "resets_at": "2027-01-23T08:00:00.000Z",
    "window": {
      "limit": "1",
      "used": "0.0641020494",
      "started_at": "2026-12-24T02:43:03.980Z",
      "resets_at": "2026-12-24T07:43:03.980Z"
    }
  },
  "total_used": "0.0641020494"
}
```

- monthly remaining % = `remaining / granted`; monthly used = `max(0, granted - remaining)`;
- 5h remaining % = `1 - used / limit`; window remaining credit = `max(0, limit - used)`;
- **`total_used` is cumulative, not this month's usage** and is not used in any calculation;
- `granted` is not in the official sample but is present in practice: when absent, monthly credit is
  derived as `window.limit × 5` (the standard 5h window is 20% of monthly credit); when `window` is
  also absent, the payload is treated as legacy and only the remaining amount is shown;
- `remaining: null` means the Gateway cannot read the balance right now; treated as a read failure
  and covered by the last good snapshot;
- amounts are strings and parsed strictly; a malformed `window` is treated as an API shape change;
- a Token Pass-only key cannot call the credits endpoint (403) — use a standard AI Gateway key;
- the quota is **team-shared**; the widget shows the account/team-wide view.

## Credentials

- Resolved in order: `ctx.credentials.resolve('VERCEL_AI_GATEWAY_API_KEY')`, process environment,
  then the documented generic `AI_GATEWAY_API_KEY`.
- The browser never touches the key; snapshot JSON contains no key.
- Routes are registered with `auth: "required"`: same-origin signed-in pages can fetch; anonymous
  requests are rejected by the host.

## Gateway egress health (v0.2.2)

- Resolves `ai-gateway.vercel.sh` across the system resolver plus 1.1.1.1 / 8.8.8.8 / 223.5.5.5 / 9.9.9.9,
  then probes each candidate IP concurrently with TLS (SNI + certificate check, 3 s total timeout).
- Settings page **Settings → Vercel Gateway** (plus a config card on the plugin detail page):
  `probeEnabled` (default true, probe only), `writeHosts` (default false; only writes the managed hosts
  block when explicitly enabled), `intervalMinutes` (1–60, default 5), `failThreshold` (1–5, default 2).
  Shows system-resolved / healthy / failing IPs, managed block, backup path and freeze state, with
  buttons to probe now, clear the managed hosts block, or confirm a manual repair and unfreeze.
- The hosts block is delimited by marker lines (`# >>> dsh-vercel-endpointlock egress begin/end >>>`)
  and only that block is touched; a hand-written line for the same hostname outside the block is a
  conflict and nothing is written. Writes back up first, journal, then verify byte-for-byte and restore +
  freeze on failure.
- **Automatic hosts writes work on both Windows and Linux (since v0.2.1)**: on Windows the file is written
  in place preserving ACLs/file identity; after writing/removing the block the plugin runs
  `ipconfig /flushdns` → `dns.lookup` confirmation → a real HTTPS check (warning only on failure).
  UTF-16 BOM and other encodings are detected, with an explicit "back up and repair hosts encoding"
  action; without permission it shows the manual snippet instead of escalating.
- v0.2.2: after a successful `repair()` the encoding-issue/warnings/managed-block state is recomputed
  immediately (no need to click "probe now"); hot upgrades (`plugin_manager` update without a full
  restart) upgrade the old `HostsStore` prototype in place, keeping queue/freeze state.
- The last healthy managed block is kept when the plugin is disabled/uninstalled or DSH exits; turn off
  auto-write or clear it before disabling.

## Install

Requires `engines.dsh` to be satisfied (`>=0.2.2-rc.5 <0.4.0-0`).

### Option 1: install from the GitHub repo (recommended)

```bash
dsh plugin --profile <profile> add git+https://github.com/IceyVanci/dsh-vercel-endpointlock.git
```

or from DSH:

```js
plugin_manager({
  action: "install_bundle",
  target: "git+https://github.com/IceyVanci/dsh-vercel-endpointlock.git",
})
```

### Option 2: install the prebuilt Release tarball

Download [dsh-vercel-endpointlock-0.3.0.tgz](https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/download/v0.3.0/dsh-vercel-endpointlock-0.3.0.tgz), then:

```bash
dsh plugin --profile <profile> add ./dsh-vercel-endpointlock-0.3.0.tgz
```

Or pass the tarball's absolute path to the plugin manager in DSH:

```js
plugin_manager({
  action: "install_bundle",
  target: "<absolute path>/dsh-vercel-endpointlock-0.3.0.tgz",
})
```

### After install

1. In **Settings → Models**, make sure `vercel-ai-gateway` has a standard AI Gateway API key
   (`VERCEL_AI_GATEWAY_API_KEY`).
2. Host plugins require a **DSH restart** to take effect.
3. Switch a session to `vercel-ai-gateway`; the usage bars appear left of the model selector.

## Layout

```
dsh-vercel-endpointlock/
├── package.json
├── CHANGELOG.md
├── cordis.patch.yml
├── client.js      browser CLI half (__ModuleLoader__ format)
├── lib/
│   ├── types.js        constants
│   ├── credentials.js  key resolution
│   ├── fetch.js        GET /v1/credits + error classification
│   ├── normalize.js    response normalization + shape checks
│   ├── service.js      credentials/fetch/snapshot/stale fallback
│   ├── refresh.js      refresh scheduling
│   ├── egress-probe.js    DNS candidate union + SNI/TLS probes
│   ├── egress-monitor.js  egress monitoring, decisions, manual lock
│   ├── hosts-file.js      managed hosts block, backup, freeze guard
│   ├── platform.js        platform detection
│   └── index.js        host entry: event subscriptions + route registration
└── test/               node:test unit tests (80)
```

## Development and tests

```bash
node --test "test/*.test.mjs"
```

No runtime dependencies; does not import `@deepseek-ai/*`; capabilities are accessed through
`ctx.get(...)` / `ctx.webServer` services.

## Known limitations

- `/v1/credits` only returns dollar credit, **no token breakdown**; per-model/per-token stats are a
  later phase.
- Fields such as `granted`, `resets_at` may evolve: a failed shape check keeps the last snapshot and
  warns instead of showing wrong numbers.
- Only shown for sessions whose current provider is `vercel-ai-gateway`.

## License

MIT
