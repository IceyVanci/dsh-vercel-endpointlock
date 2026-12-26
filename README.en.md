# dsh-vercel-endpointlock

A DeepSeek Harness (DSH) Web plugin: inspect candidate IPs for `ai-gateway.vercel.sh` under **Settings → Vercel 端点 IP** and pin one reachable IP through a local hosts managed block. It also keeps a Vercel Token Pass usage indicator.

[中文](README.md) · [GitHub](https://github.com/IceyVanci/dsh-vercel-endpointlock) · [Issues](https://github.com/IceyVanci/dsh-vercel-endpointlock/issues) · [Release v0.3.0](https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/tag/v0.3.0)

> **This is an availability / diagnostic tool, not a speed-up.** Probing only performs a TLS handshake with SNI and certificate validation. It makes no model API calls, does not measure TPS and does not rank IPs by speed. Pinning simply uses your chosen IP; controlled testing found no stable fastest IP.

## Features

### Settings → Vercel 端点 IP

The same panel also appears as the config card on the plugin detail page.

- **Check all IPs now**: query `ai-gateway.vercel.sh` A records from the system resolver and 1.1.1.1, 8.8.8.8, 223.5.5.5, 9.9.9.9 (2-second timeout per resolver, one try). For every candidate, run one concurrent TLS handshake with the domain as SNI and certificate validation enabled (3-second total timeout). The probe establishes a TLS connection only; it sends no HTTP request.
- **Table**: columns Endpoint IP / Status / TLS connect / DNS source / Action. Reachable rows show ✓ reachable; failures show ✕ unreachable plus an error code. TLS connect is the handshake time in milliseconds; DNS source lists the resolvers that returned the IP (the system resolver or a public DNS address). The settings panel reads a Host snapshot every 10 seconds and shows the last / next check time, the current system DNS answer and warnings.
- **Pin**: only an IP that was reachable in this check, with a writable, non-frozen hosts file and ok encoding, can be pinned. Clicking Pin first performs another SNI + certificate-validated TLS check of that IP. On success it writes **that single IP** into the managed hosts block, stores `lockedIp` and flushes DNS. A hosts write or config-save failure is not reported as success.
- **Unpin / restore system DNS**: clears `lockedIp`, removes the managed hosts block, flushes DNS and sets `writeHosts` to false. The button appears only when a pin or managed block exists.
- **After pinning**: later checks always include `lockedIp` in the probe set even if system DNS no longer returns it. If it is unreachable, the plugin only emits a `locked_unhealthy` warning and does not switch IPs automatically. With a non-empty `lockedIp`, the `writeHosts` fallback logic is ignored.
- **Optional automatic fallback (default off)**: when both `probeEnabled` and `writeHosts` are enabled, all-healthy system DNS candidates remove the managed block; when the system DNS answer has failures or health cannot be confirmed, up to four healthy candidates are written to the managed block. This mode is exclusive with manual pinning and is ignored while `lockedIp` exists.

### The managed hosts block

- Only the plugin's own block is touched, delimited by `# >>> dsh-vercel-endpointlock egress begin >>>` and `# <<< dsh-vercel-endpointlock egress end <<<`. A hand-written `ai-gateway.vercel.sh` line outside the block is treated as a conflict and nothing is written.
- Writes back up first, use a journal / serial queue and read the file back byte-for-byte; on failure the previous content is restored and the store is frozen. The panel shows the backup path, a block preview, errors and warnings.
- Hosts writing works on Windows and Linux. On Windows the file is written in place, keeping its ACLs and file identity. After a write or delete the plugin tries to flush DNS; after a write it also confirms with `dns.lookup` and performs an HTTPS check. Those checks only add warnings on failure and do not roll back a written block.
- NUL prefixes, UTF-16 BOMs and similar hosts encodings are detected. “Back up and repair hosts encoding” backs up first, then repairs; “Confirm manual repair and unfreeze” clears a freeze after you fix the file by hand.
- Without hosts write permission you can still check and view the table, but cannot pin. Disabling or uninstalling the plugin does **not** remove the managed block; click “Unpin / restore system DNS” first.
- A hosts change only affects connections that actually resolve through the system hosts file / DNS. Traffic through a proxy or TUN, existing connection reuse or other resolution paths may not be affected.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `probeEnabled` | `true` | Whether to check candidates every `intervalMinutes`. If this is `false` but `lockedIp` exists, the pinned path still probes on its schedule. |
| `writeHosts` | `false` | Allow automatic fallback writes to hosts when system DNS is unhealthy. Ignored while `lockedIp` is set. |
| `intervalMinutes` | `5` | Check interval, 1–60 minutes. |
| `failThreshold` | `2` | Consecutive failures needed before an IP is marked dead, 1–5. |
| `lockedIp` | empty string | The single pinned IPv4. Set by Pin / cleared by Unpin / restore system DNS; usually not edited by hand. |

Clicking “Save settings” persists through DSH's config editor; the UI says the plugin restarts to apply the change.

## Install

Requirements: DSH `>=0.2.2-rc.5 <0.4.0-0` (`engines.dsh`) and Node.js `>=20.0.0`.

### From the GitHub repository (recommended)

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

### From the GitHub Release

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

### Usage

1. After installation, open **Settings → Vercel 端点 IP** (if the panel is not there yet, reload the plugin or restart DSH as prompted).
2. Click “Check all IPs now” and review the table's reachability, TLS connect time and DNS sources.
3. Click Pin in the row of a reachable IP you want to use. On success the top shows “已锁定: <IP> · 可达” and a managed hosts block preview appears.
4. To return to system DNS, click “Unpin / restore system DNS”. This clears `lockedIp`, removes the block and disables automatic fallback. Do this before disabling or uninstalling the plugin.

The endpoint panel needs no Vercel API key. Only the usage indicator needs a standard AI Gateway API key: configure `VERCEL_AI_GATEWAY_API_KEY` for `vercel-ai-gateway` under **Settings → Models**, and switch the session model to `vercel-ai-gateway`.

## Included Vercel Token Pass usage indicator

The usage indicator is a retained companion feature, not the main feature of this plugin. Its implementation and data model come from the upstream `dsh-vercel-tokenpass-usage` project (see References below).

- It appears left of the model selector only when the current session's model provider is `vercel-ai-gateway`; it is hidden when there is no active Token Pass.
- It shows the remaining percentage of the 5-hour window and the monthly allowance. Hover or keyboard focus shows the plan, used / limit, reset countdown and reading time; clicking refreshes it.
- Data comes from `GET https://ai-gateway.vercel.sh/v1/credits`. Credentials are taken first from `VERCEL_AI_GATEWAY_API_KEY` (DSH credentials, then process environment), then `AI_GATEWAY_API_KEY`. The key is never sent to the browser.
- The Host owns the cache, refresh scheduling and stale-snapshot fallback. 401/403/404 are not hidden by an old snapshot; network, timeout, 429, 5xx and malformed responses may fall back to a previous good snapshot marked “可能过期”.
- The endpoint only reports dollar credit, not token details, and totals are team-wide. Shape validation reports when fields change.

## Measured results and limitations

- The controlled test on 2026-12-25 (56 valid samples, one machine, one time window, one fixed prompt, 512-token output) found no throughput difference between the two model names: median decode TPS was 300.43 for `flash` and 294.84 for `flash-1214`; across the 48 balanced samples the direction reversed (296.76 vs 304.50); max effort retest was 91.2 vs 95.0 (p≈0.36).
- At that time `64.239.{109,123}.129` was unreachable; the six reachable IPs had no stable fastest ranking (within-block p≈0.45, η²≈0.10), and all 56 `x-vercel-id` values were `sin1::syd1::`. TLS connect time is handshake time only and is not evidence of TPS.
- “Reachable” means a TLS handshake with SNI and certificate validation succeeded; it does not prove model API availability. This plugin makes no model API calls and does not measure TPS.
- The measurements apply only to that machine, egress, time window and prompt on 2026-12-25 and do not generalise to other networks or times.
- Usage indicator: `/v1/credits` returns dollar credit only (no token detail), and balances are shared at team level. Fields such as `granted` may evolve; invalid shapes keep an old snapshot or report an error.

## Source layout and development

```text
dsh-vercel-endpointlock/
├── package.json
├── CHANGELOG.md
├── cordis.patch.yml
├── client.js            browser module (__ModuleLoader__)
├── lib/
│   ├── credentials.js   Vercel API key resolution
│   ├── egress-monitor.js egress monitor, pin/unpin, automatic fallback
│   ├── egress-probe.js  DNS candidate union + SNI/TLS probing
│   ├── fetch.js         /v1/credits request and error classification
│   ├── hosts-file.js    managed hosts block, backup, journal, freeze guard
│   ├── index.js         route registration and event subscriptions (Host entry)
│   ├── normalize.js     usage response normalisation and shape validation
│   ├── platform.js      Windows / Linux hosts path detection
│   ├── refresh.js       usage refresh scheduling
│   ├── service.js       credentials / fetch / snapshot / stale fallback
│   └── types.js         constants
└── test/                node:test unit tests (80)
```

```bash
node --test "test/*.test.mjs"
```

No runtime dependencies; no `@deepseek-ai/*` imports. Host capabilities are accessed through `ctx.get(...)` / `ctx.webServer` services. Do **not** remove the temporary `SystemRoot` / `DSH_PROFILE_DIR` isolation at the top of `test/index.test.mjs`: without it, `apply()`'s cleanup would touch the real hosts file.

## References

- **Upstream project**: [zzl0244/dsh-vercel-tokenpass-usage](https://github.com/zzl0244/dsh-vercel-tokenpass-usage) (v0.2.2, commit `788ee2091dafd4b2cf14504ac7782ba10a584c52`, MIT, Copyright (c) 2026 zzl0244). This plugin's usage indicator, `/v1/credits` credential/refresh handling, DNS/TLS probing and the managed hosts block / backup / journal / freeze guard derive from that project. Single-IP manual pinning and the **Settings → Vercel 端点 IP** panel are extensions built on it.
- **DeepSeek Harness**: [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness). Reference for the plugin host and Web plugin APIs (`ctx.webServer`, client slots, config editor); development used the plugin documentation of the installed 0.3.0-rc.5 version.
- **Vercel AI Gateway REST API**: [Credit balance](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance) (`GET /v1/credits`), the field reference for the usage indicator.
- **Measurement record**: the 2026-12-25 DNS rotation sampling, per-IP TLS probes and 56 streaming requests. The record lives with this project's handoff material and is not distributed in the npm package.

## License

MIT. See [LICENSE](LICENSE) for the original copyright and licence text.
