# Security Policy

The plugin runs inside a Signal K server on a vessel and makes outbound
HTTPS calls to OpenRouter, so the most important security boundary is
your OpenRouter API key.

## Supported Versions

We actively support the following versions with security updates:

| Version | Supported |
| ------- | --------- |
| 0.9.x   | Yes       |
| 0.8.x   | Yes       |
| < 0.8   | No        |

## Reporting a Vulnerability

We take the security of OpenRouter Companion seriously. If you discover a
security vulnerability, please follow these guidelines.

### How to Report

**Please do NOT report security vulnerabilities through public GitHub issues.**

Instead, please report them via one of these methods:

1. **GitHub Security Advisory**: use the [GitHub Security Advisory](https://github.com/NearlCrews/signalk-openrouter-companion/security/advisories/new) feature (preferred).
2. **Direct contact**: reach the maintainer via [GitHub](https://github.com/NearlCrews) with "SECURITY" in the subject line.

### What to Include

Please include the following information in your report:

- **Description** of the vulnerability (the class, such as credential
  leak, injection, or denial of service)
- **Steps to reproduce** the issue, with affected file paths and the
  smallest reproducer you can provide
- **Potential impact** of the vulnerability
- **Suggested fix** (if you have one)
- **Your contact information** for follow-up

### Response Timeline

- **Initial Response**: within 48 hours of the report on a best-effort
  basis (this is a one-maintainer project, not a 24/7 security team)
- **Status Update**: within 7 days, severity and scope are confirmed
- **Fix Timeline**: critical within 1 week, high within 2 weeks, medium
  within 1 month, low best-effort

### Scope

In scope: the plugin's own code under `src/`, the published npm tarball
contents, and the dependencies declared in `package.json` (one direct
runtime dependency today: `croner`).

Out of scope:

- The Signal K server itself: report to [SignalK/signalk-server](https://github.com/SignalK/signalk-server).
- OpenRouter's API or any individual model behavior: report to OpenRouter.
- QuestDB or InfluxDB: report database vulnerabilities to the relevant
  upstream project.
- The user's local NMEA 2000 bus.

## Security Best Practices

When using this plugin:

1. **Use a dedicated API key**: give this plugin its own OpenRouter API
   key so you can revoke it without impacting other tools.
2. **Cap the spend**: set "Maximum calls per day" to a hard cap on analyzer
   runs, so a stuck loop cannot burn through credit. It accepts 1 to 1000,
   and the runtime clamps anything outside that range, so the bound cannot
   be edited away. Read it as a cap on analyzer runs only. The panel's
   "Test API key" button is deliberately outside it: a test makes a billed
   OpenRouter call that the cap neither counts nor stops, so an operator
   debugging connectivity cannot run themselves out of analyzer calls. That
   route carries its own limits instead. Presses that overlap an in-flight
   test share the one call, and for five seconds after a test finishes the
   next press is refused, so a held or repeated button cannot spend in a
   loop. Each test that does run carries the same 2000-token completion
   bound as every other call, so a model that ignores the one-word
   instruction can bill for a full completion.
3. **Access Control**: keep the Signal K server's admin UI behind
   authentication. The plugin's REST routes are admin-gated, and its PUT
   triggers go through `app.registerPutHandler`, so anyone who can write
   `vessels.self` paths on your server can fire analyzer runs.
4. **Treat report text as untrusted**: LLM prompts are not sandboxed. If
   an attacker can write arbitrary deltas to the watched paths
   (`propulsion.*`, `electrical.batteries.*`), they can influence the
   model's input, and the published prose could carry attacker text. The
   output is only published as Signal K notifications, never executed.
   Producer-controlled strings reach a prompt bounded and labeled: each
   per-path list stops at 250 rows and states what it left out, free text
   is clamped per field and marked when it was cut, and the weather prompt
   carries no `$source` at all, because that prompt's answer decides a
   notification state.
5. **Monitor disk usage**: the JSONL report log rotates at 8 MB and keeps
   one previous generation as `reports.jsonl.1`, so it costs at most twice
   that on a constrained device. Nothing prunes the rotated file.
6. **Keep Updated**: always use the latest version, and keep your Node.js
   runtime up to date. There is no outbound TLS pinning; the plugin
   trusts the system CA store for openrouter.ai and any HTTPS history-provider
   URL. Onboard HTTP history providers are not encrypted, so keep them on a
   trusted vessel network.

## Dependency Security

This project uses:

- `npm audit` for runtime-only vulnerability scanning on every push and pull
  request, and full-tree scanning in a weekly workflow and before every release
- Automated dependency updates via Dependabot for security patches

Run a security audit:

```bash
npm run audit:release
npm run audit:runtime
```

## Data Handling

- **OpenRouter API key**: stored only in Signal K's plugin config
  (`~/.signalk/plugin-config-data/signalk-openrouter-companion.json`) and
  never logged. The schema marks the field as a password input. If you
  see the key echoed in logs, that is a bug, please report it.
- **Vessel telemetry sent to OpenRouter**: each analyzer's prompt includes the
  relevant subset of telemetry, such as engine RPM, fuel rate, battery voltage
  and state of charge, and weather readings. The plugin does not deliberately
  collect position coordinates, the vessel name, or the MMSI, but prompts can
  include Signal K path and source labels plus locally assigned engine and
  battery identifiers. If you do not want telemetry leaving the boat, do not
  enable the analyzers.
- **Generated reports**: written locally to `reports.jsonl` in the
  plugin's data directory and published as Signal K notifications. The log
  stores the generated prose and run metadata, not the exact prompt or raw
  telemetry payload. The prose can still repeat or summarize telemetry values
  that were sent to OpenRouter.
- **History-provider credentials**: an optional InfluxDB username, password,
  or API token is stored in the same Signal K plugin configuration. The panel
  renders the secret as a password field, passes it to Signal K's configuration
  callback when saving, and sends it to the authenticated connection-test route.
  The saved credential travels only to the saved host: a test that names a
  different URL has to carry its own. Runtime InfluxDB queries send it only in
  the authorization header. Status and error responses do not include it.

## Signal K Security

This plugin operates within the Signal K server environment. Please also
refer to the [Signal K server documentation](https://demo.signalk.org/documentation/)
and Signal K server security best practices.

## Marine Safety Notice

This plugin reports on engine, battery, and weather telemetry aboard a
vessel. While we strive for security and reliability:

- **Not for Safety-Critical Use**: the battery threshold alerts are
  written by a cloud LLM call bounded by a shared daily budget, so a
  crossing can go unreported when the budget is spent or OpenRouter is
  unreachable. Pair the alerts with a hardware or BMS alarm.
- **Professional Equipment**: always maintain certified monitoring and
  alarm equipment for engine and electrical systems.
- **Regular Verification**: the reports are generated prose; verify any
  surprising claim against your instruments before acting on it.
- **Test Thoroughly**: test in non-critical conditions before relying on
  this plugin.

## Disclosure Policy

- We will coordinate disclosure timing with the reporter.
- Public disclosure will occur after a patched release is available and
  users have had at least 7 days to update.
- Credit will be given to reporters (if desired).
- A security advisory will be published on GitHub.
