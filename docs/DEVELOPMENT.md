# Development

Technical documentation for working on `signalk-openrouter-companion`. For user-facing install and configuration, see [README.md](../README.md) and [CONFIGURATION.md](CONFIGURATION.md). For contribution flow, see [CONTRIBUTING.md](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/.github/CONTRIBUTING.md).

## Architecture

This repository is one npm package. New monitoring domains land as `Analyzer` modules under `src/analyzers/`, sharing the same plugin lifecycle, configuration, and release unit.

### Top-level layout

```text
src/
├── index.ts          Plugin entry: lifecycle, subscriptions, PUT, and REST registration
├── schema.ts         JSON Schema storage shape and server metadata
├── types.ts          Plugin options, defaults, and mergeWithDefaults
├── callBudget.ts     Shared daily call cap defaults and bounds
├── cronPresets.ts    Shared schedule dropdown presets
├── severityFloors.ts Shared forecast severity-floor presets and guards
├── historyConfig.ts  Shared history provider ids, migration, and URL validation
├── analyzers/        Analyzer interface, registry, ids, and the seven analyzer modules
├── configpanel/      Module Federation React panel, API helpers, components, and hooks
└── core/             Trigger router, buffer, monitors, OpenRouter client, publisher, and history providers
```

### Analyzer contract

Each analyzer implements `Analyzer<I>` in `src/analyzers/Analyzer.ts`:

```typescript
export interface Analyzer<I extends AnalysisInput = AnalysisInput> {
  readonly id: AnalyzerId;
  readonly title: string;
  readonly triggers: ReadonlyArray<TriggerSpec>;
  readonly watchedPaths?: ReadonlyArray<string>;
  readonly failureAudible?: boolean;
  runKey?(ctx: TriggerCtx): string | null;
  publishDirect?(ctx: TriggerCtx, deps: AnalyzerDeps): Promise<boolean | 'enrich'>;
  collectContext(ctx: TriggerCtx, deps: AnalyzerDeps): Promise<I | null>;
  buildPrompt(input: I): { system: string; user: string };
  publishOutput?(
    text: string,
    ctx: TriggerCtx,
    deps: AnalyzerDeps,
    run: PublishRunMeta,
    input: I,
  ): Promise<void>;
}
```

- `collectContext` returns `null` to skip a run without spending an OpenRouter call.
- `publishOutput` defaults to a nominal report. Forecast applies severity checks. Battery enrichment appends a log entry only.
- `publishDirect` delivers crossings and recoveries before the concurrency guard. A return value of `'enrich'` permits a budgeted follow-up in cloud mode. A busy subject skips enrichment while all local transitions still publish.
- `runKey` serializes concurrent runs per subject (for example, per bank and alert kind) instead of globally per analyzer.
- `failureAudible` defaults to silent (`visual` only). `alerts` sets it to `true` so sustained alert failures remain audible.
- `watchedPaths` declares fixed Signal K paths to buffer unconditionally; `index.ts` subscribes the union across enabled analyzers.

State analyzers (`maintenance`, `health`, `liveness`) read the in-memory `RollingBuffer` and live tree; transition analyzer (`alerts`) reacts to `BatteryMonitor` threshold events; trend analyzers (`aging`, `drift`, `forecast`) read history providers (`forecast` treats history as an optional baseline over the 26-hour buffer).

## REST API

All routes mount under `/plugins/signalk-openrouter-companion/api/*` via `registerWithRouter` and remain admin-only through Signal K's server-side auth.

| Verb | Path | Purpose |
| --- | --- | --- |
| GET | `/api/status` | Live status snapshot for the panel |
| POST | `/api/openrouter/test` | Probe the saved API key (exempt from daily budget, coalesced, 5 s cooldown) |
| GET | `/api/openrouter/models` | Proxy to the OpenRouter models list (cached 1 h) |
| POST | `/api/signalk/test` | Check the default Signal K history provider without database settings |
| POST | `/api/questdb/test` | Probe a QuestDB URL |
| POST | `/api/influxdb/test` | Probe an InfluxDB 1.x or 2.x InfluxQL endpoint |
| POST | `/api/analyzers/:id/preview` | Build a saved request without publishing or spending a call |
| POST | `/api/analyzers/:id/fire` | Manually trigger an analyzer |
| GET | `/api/analyzers/:id/reports?limit=N` | Tail `reports.jsonl` for an analyzer (default 10, max 100; rotates at 8 MB) |
| GET | `/api/analyzers/:id/prompt` | Return `{ default, current }` for the prompt editor |

Manual fire is also available through Signal K PUT paths (`plugins.openrouter-companion.<analyzer>.run`), which consume the shared daily budget. Sanitize producer-controlled identifiers and text with `sanitizeProducerString` before inserting them into prompts.

## Synthetic model comparison

Run `npm run --silent benchmark` for an offline check. Add `-- --custom` for a separate synthetic prompt variation. Both use fixed engine, battery and weather data. Neither reads vessel files, operator prompts or credentials.

For a paid comparison, supply `OPENROUTER_API_KEY` through the environment and run `npm run --silent benchmark -- --live`. Add `--custom` to that command to evaluate the variation separately. Each live run checks model support and prices, then makes up to nine calls outside the plugin budget. Each call allows 8,000 completion tokens and no retries. Requests deny provider data collection and specify maximum prices. The benchmark compares the default model at normal and low reasoning effort with a second model at low effort.

JSON rows include elapsed milliseconds, reported cost in USD (null if unavailable) and failed checks for report format, measurements, missed alarms, severity and selected unsupported claims. These checks cover specific examples. Review further cases before changing a production default. No actual request text or model replies are exported.

## Build and tests

```bash
npm run build                  # clean + declarations + backend bundle + panel + check:panel
npm run build:types            # TypeScript declarations to dist/
npm run build:bundle           # esbuild ESM backend bundle (dist/index.js)
npm run build:panel            # webpack Module Federation panel (public/)
npm run check:panel            # snui-check-consumer + non-strict share check
npm test                       # Vitest suite, single run
npm run test:watch             # Vitest watch mode
npm run test:coverage          # Vitest with coverage
npm run test:browser           # Chromium panel tests against current build
npm run test:browser:cross     # desktop/mobile Chromium, Firefox, and WebKit
npm run test:integration       # mount packed tarball inside a disposable Signal K server
npm run test:guards            # unit tests for scripts/guards.mjs
```

The panel bundles exact-pinned `signalk-nearlcrews-ui` 0.15.0 and consumes host-provided React 19 and React DOM singletons via the share map exported from `signalk-nearlcrews-ui/federation`. Do not add `strictVersion` to those shares: Signal K Admin can register a lower React version string than it actually ships. Browser support requires native CSS `@scope`: Chromium or Edge 124+, Firefox 146+, or Safari 17.5+.

The native history adapter calls `app.getHistoryApi()` and requests this vessel's recorded values without a resolution. It maps columns by path and reduces successive windows in timestamp order. It retries a window with a shorter range when it reaches the QuestDB raw row limit. A query that exceeds the time, row, or request budget fails without returning partial results.

For the integration test, install the packed plugin and server in a fresh directory, then run `node fixtures/history/install.mjs /path/to/disposable-host` before starting that server. The fixture registers a history provider, enables Local mode, and supplies synthetic battery readings for the Aging preview. Use a fresh host for each run.

The browser fixture defaults to port 4174 (override with `ORC_BROWSER_PORT`). Run `npm run screenshots` to regenerate the 1280 by 800 PNG App Store captures. `npm run test:integration` requires `SIGNALK_URL` pointing at a disposable Signal K server with security disabled; set `SIGNALK_BROWSER_CHANNEL` (for example `chrome`) to use a local browser channel.

Shared test mocks live in `tests/_mocks.ts` (`makeMockApp`, `makeAnalyzerDeps`, `makeQuestDBStub`, and `makePluginRuntime`).

## Lint, verification, and CI

```bash
npm run lint                   # Biome, ESLint, markdownlint, and cspell
npm run lint:fix               # safe Biome and ESLint fixes
npm run format:check           # verify Biome formatting
npm run cruise                 # dependency-cruiser boundaries (including type edges)
npm run deadcode               # Knip unused files, exports, and dependencies
npm run type-check             # TypeScript 7 across all projects
npm run type-check:ts6         # TypeScript 6 compiler API check
npm run check:links:local      # local Markdown files and heading fragments
npm run check:links:external   # networked external-link check
npm run ci:workflows           # workflow SHA pins, concurrency, and release invariants
npm run verify:commit          # commit gate (pre-commit hook)
npm run verify:fast            # commit gate plus both type checks
npm run verify                 # fast gate, coverage, build, and size budgets (pre-push hook)
npm run verify:browser         # verify plus Chromium
npm run verify:ci              # verify, cross-browser, package:check, and audit:runtime
npm run verify:release         # verify:ci plus full development-tree audit
```

Enable repository-owned Git hooks with `npm run hooks`. `npm run size` enforces the 65 kB backend bundle budget, and `scripts/panel-size-baseline.json` tracks the panel gzip baseline. `npm run package:check` validates tarball contents, icon/screenshot dimensions, `@types/node` major alignment, and `THIRD_PARTY_NOTICES.md` (regenerate with `npm run licenses` after dependency changes).

CI workflows under `.github/workflows/`:

- `plugin-ci.yml`: Signal K reusable workflow on Node 22, 24, and 26 across Linux, macOS, and Windows (no armv7 lane).
- `ci.yml`: `verify:ci` on Node 26 plus `signalk-admin` integration checks on Signal K 2.25.0 and `latest`.
- `weekly.yml`: sole scheduled workflow; runs external links, development-tree audit, `codeql.yml`, and `workflow-security.yml`.
- `publish.yml`: injects `gitHead`, runs `verify:release`, packs once, and publishes via npm trusted publishing (no stored token).

### TypeScript toolchain

Two TypeScript compilers are installed through npm aliases in `devDependencies`:

- `@typescript/native` aliases the native TypeScript 7 compiler. `npm run build:types` and `npm run type-check` invoke it through `scripts/tsc.mjs`. Never call bare `tsc`, because npm links `node_modules/.bin/tsc` to whichever alias installed last.
- `typescript` aliases `@typescript/typescript6`, supplying the TypeScript 6 compiler API required by `typescript-eslint`, Knip, and dependency-cruiser. `npm run type-check:ts6` runs it via `scripts/tsc.mjs --ts6`.

`scripts/tsc.mjs --all` owns the project list. Collapse back to a single `typescript` dependency once `typescript-eslint` supports TypeScript 7 and confirm emitted declarations in `dist/` are unchanged.

### Dependency pins requiring manual care

- Pin `@types/react` and `@types/react-dom` exactly alongside `react` and `react-dom`; bump all four together.
- Run `npm run approve-scripts` after every `esbuild` version bump so `allowScripts` stays current (`npm run approve-scripts:check` verifies it).
- `npm run lint:docs` invokes `markdownlint` directly via `scripts/check-markdown.mjs` (avoiding glob-stack advisories in `markdownlint-cli2`) and rejects relative links in `README.md`.

## Local development

```bash
ln -s "$(pwd)" ~/.signalk/node_modules/signalk-openrouter-companion
npm run build
sudo systemctl restart signalk.service
```

Wait for `dist/index.js` to finish writing before restarting Signal K. For panel-only changes, run `npm run build:panel`, restart Signal K, and hard-refresh the admin tab to clear cached `remoteEntry.js`.

## Conventions

- No em dashes in code, commits, PR descriptions, or documentation.
- Add comments only for non-obvious constraints or invariants.
- Validate only at system boundaries.
- Notification paths use `notificationReportPath(id)`; PUT paths use `pluginPutPath(id)` (`plugins.openrouter-companion.<analyzer>.run`).
- Use SI base units (`V`, `A`, `K`, `J`, SoC ratio 0 to 1, and RPM in `Hz` where 1 Hz = 60 RPM).

### Adding a new analyzer

1. Classify the analyzer as **state**, **transition**, or **trend**. State and trend use `publishReport`; transition publishes to a custom path with `alertIdFor(path)`.
2. Add the id and title to `src/analyzers/ids.ts` (`ANALYZER_IDS` and `ANALYZER_TITLES`).
3. Create `src/analyzers/<name>.ts` implementing `Analyzer<I>` using `buildTriggers(this.id, cfg.triggers)` and `resolveSystemPrompt`.
4. Register the factory in `src/analyzers/registry.ts::ANALYZER_FACTORIES`.
5. Register the default prompt in `src/analyzers/registry.ts::ANALYZER_DEFAULT_SYSTEM_PROMPTS`.
6. Add the config block (including `customSystemPrompt?: string`) to `src/types.ts::PluginOptions['analyzers']` and `DEFAULT_OPTIONS`.
7. Add the corresponding storage schema section in `src/schema.ts`.
8. Add unit tests under `tests/<name>.test.ts` using `makeAnalyzerDeps` (and `makeQuestDBStub` for trend analyzers).
9. Document the analyzer in `README.md`, `docs/CONFIGURATION.md`, and `CHANGELOG.md`.

## Tech stack

- Node.js 22.18+ runtime (`^22.22.2 || ^24.15.0 || ^26.0.0` for development)
- TypeScript 7 strict (with TypeScript 6 API for lint tooling), ESM, ES2023 target
- `@signalk/server-api` `>=2.24.0 <3` peer dependency; Signal K server 2.25.0+ for ESM panel loading
- `croner` (sole runtime dependency), bundled by esbuild into `dist/index.js`
- Webpack 5, React 19, React DOM 19, and `signalk-nearlcrews-ui` 0.15.0
- Biome, ESLint, dependency-cruiser, Knip, Vitest with v8 coverage, and Playwright

## License

Apache-2.0. Copyright 2026 Nearl Crews. See [LICENSE](../LICENSE) and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
