# OpenRouter Companion

[![npm version](https://img.shields.io/npm/v/signalk-openrouter-companion.svg)](https://www.npmjs.com/package/signalk-openrouter-companion)
[![npm downloads](https://img.shields.io/npm/dm/signalk-openrouter-companion.svg)](https://www.npmjs.com/package/signalk-openrouter-companion)
[![CI](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/ci.yml/badge.svg)](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/ci.yml)
[![Signal K Plugin CI](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/plugin-ci.yml/badge.svg)](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/plugin-ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](https://nodejs.org)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/nearlcrews)

A [Signal K](https://signalk.org) plugin that runs OpenRouter-hosted LLM analyzers over your vessel's propulsion, electrical, and weather telemetry and publishes plain-prose reports as Signal K notifications. Cloud reports require an [OpenRouter](https://openrouter.ai) API key.

> Battery crossings and recoveries publish locally, even offline or over budget. Keep an independent hardware or BMS alarm.

## What's new in 0.8.3

Battery alerts now work offline, and you can check what a report would send before enabling cloud calls.

- **Local alerts.** Crossings and recoveries publish immediately. In cloud mode, a model reply can add context to the log without changing the alarm.
- **Request preview.** Select **Local mode** and save without a key. Open **Edit prompt** and choose **Preview saved request** to inspect the data and provider rules.
- **More reliable reports.** Weather alerts use recent observations. Failed reports preserve active warnings. Long prompts prioritize raised engine notifications and flag omitted data.
- **Updated model and panel.** New installations use Claude Haiku 5.5. Saved models and prompt overrides are preserved. The panel uses `signalk-nearlcrews-ui` 0.15.0.

See the [v0.8.3 changelog entry](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/CHANGELOG.md#v083) and the [full release history](https://github.com/NearlCrews/signalk-openrouter-companion/releases).

## Features

- **Seven independent analyzers.** Engine-session maintenance, battery health, battery threshold alerts, capacity aging, engine performance drift, sensor liveness, and an opt-in weather outlook.
- **Plain-prose Signal K notifications.** Readable in the Data Browser, each starting with a concise headline suitable for a chartplotter alert.
- **Flexible triggers.** Run each analyzer on a cron schedule, a Signal K PUT request, or a vessel event (engine stop or battery threshold crossing).
- **Daily spend cap.** Hard UTC daily call budget (default 20 calls/day) plus token and estimated cost reporting.
- **Rotating report log.** Appends every run and its full text to `reports.jsonl` in the plugin data directory.
- **Selectable history backends.** Uses QuestDB, InfluxDB 1.x, or InfluxDB 2.x (via InfluxQL compatibility) for trend analyzers.
- **NMEA 2000 alert forwarding.** Battery alerts carry stable alert ids that [`signalk-nmea2000-emitter-cannon`](https://github.com/NearlCrews/signalk-nmea2000-emitter-cannon) can forward to a chartplotter.
- **Accessible configuration panel.** Built on [`signalk-nearlcrews-ui`](https://github.com/NearlCrews/signalk-nearlcrews-ui) with live status, prompt editing, manual Fire now triggers, and `Match Admin`, `Match device`, Light, Dark, and Night themes.

## Screenshots

| View | Preview |
| --- | --- |
| Light theme | ![The configuration panel's live status grid and OpenRouter settings in the Light theme](assets/screenshots/panel-overview.png) |
| Dark theme | ![The configuration panel's live status grid and OpenRouter settings in the Dark theme](assets/screenshots/panel-overview-dark.png) |
| Night theme | ![The configuration panel's live status grid and OpenRouter settings in the Night theme](assets/screenshots/panel-overview-night.png) |
| Analyzer cards | ![The Analyzers section of the configuration panel, with one collapsible card per analyzer and Fire now, View reports, and Edit prompt controls](assets/screenshots/panel-analyzers.png) |

## Requirements

- [Signal K server](https://github.com/SignalK/signalk-server) 2.25.0 or newer, before 3.0.0. Version 2.25 added the ESM configurator-container loading this panel requires.
- Node.js 22.18 or newer.
- A browser with native CSS `@scope`: Chromium or Edge 124+, Firefox 146+, or Safari 17.5+.
- An [OpenRouter](https://openrouter.ai) API key for paid reports only.
- Optional history writer and database for trend analyzers: [`signalk-questdb`](https://www.npmjs.com/package/signalk-questdb), [`signalk-to-influxdb`](https://www.npmjs.com/package/signalk-to-influxdb) (1.x), or [`signalk-to-influxdb2`](https://www.npmjs.com/package/signalk-to-influxdb2) (2.x). `aging` and `drift` require history; `forecast` uses it optionally; the other four work without it.

## Installation

Install from the Signal K admin UI under **Apps and Plugins, then Store**, or from npm:

```bash
cd ~/.signalk
npm install signalk-openrouter-companion
```

For source builds and local linking, see the [development guide](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/DEVELOPMENT.md).

## Quick start

1. Open **Apps and Plugins, then Plugin Configuration** and enable **OpenRouter Companion**.
2. Select **Local mode** or enter an OpenRouter API key. Save before testing connectivity.
3. Keep the default model (`anthropic/claude-haiku-5.5`) and daily call cap (20), or adjust them for your budget.
4. Select your history source (**Disabled**, **QuestDB**, or **InfluxDB**) if you use `aging`, `drift`, or historical weather baselines.
5. Enable the **forecast** analyzer if you have an onboard barometer/anemometer or [`signalk-virtual-weather-sensors`](https://www.npmjs.com/package/signalk-virtual-weather-sensors).
6. Save your settings and review reports from any analyzer card or in the Data Browser.

See the [configuration guide](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/CONFIGURATION.md) for InfluxDB setup, JSON-only provider routing, Bring-Your-Own-Key cost notes, retry behavior, and notification corroboration rules.

## Configuration

| Setting | Description | Default |
| --- | --- | --- |
| OpenRouter API key | Required for cloud reports. | n/a |
| Model | OpenRouter model slug. | `anthropic/claude-haiku-5.5` |
| Maximum calls per day | Hard cap on analyzer calls per UTC day (1 to 1000). The Test button is rate-limited separately. | 20 |
| History source | Disabled, QuestDB, or InfluxDB (1.x or 2.x) for trend analyzers. | QuestDB; `http://localhost:9000` |
| Analyzers | Enable or disable each of the seven analyzers independently. | six on; `forecast` opt-in |

## Analyzers

- **maintenance:** narrative summary of each completed engine session (fires on engine stop).
- **health:** daily snapshot of every battery bank.
- **alerts:** real-time battery threshold crossings (low SoC, cell imbalance) published with stable alert ids for NMEA 2000 forwarding. Both transitions work offline.
- **aging:** monthly battery capacity loss per bank over configurable windows (default 30 and 90 days; requires history).
- **drift:** weekly engine fuel economy and per-RPM drift against a trailing baseline (default 30 days; requires history).
- **liveness:** daily check for stale or multi-source paths that other analyzers depend on.
- **forecast:** opt-in weather outlook every 3 hours from barometric, wind, and weather trends (works with onboard sensors or [`signalk-virtual-weather-sensors`](https://www.npmjs.com/package/signalk-virtual-weather-sensors)); corroboration and severity-floor rules are documented in the [configuration guide](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/CONFIGURATION.md#forecast-severity-floor-and-corroboration).

## Documentation

- [Configuration guide](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/CONFIGURATION.md)
- [Development guide](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/DEVELOPMENT.md)
- [Changelog](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/CHANGELOG.md)
- [Contributing](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/.github/CONTRIBUTING.md)
- [Security policy](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/.github/SECURITY.md)

## License

Apache-2.0: see the [license](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/LICENSE) for the full text. Bundled dependency attributions are in [third-party notices](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/THIRD_PARTY_NOTICES.md). The software is provided "AS IS", without warranty of any kind. Treat generated reports and alerts as advisory, and keep independent engine and battery monitoring in place.

## Support

Written and maintained by [Nearl Crews](https://github.com/NearlCrews). Thanks to the [Signal K Project](https://signalk.org/), [OpenRouter](https://openrouter.ai), [QuestDB](https://questdb.io), and [InfluxData](https://www.influxdata.com). Pairs well with [`signalk-virtual-weather-sensors`](https://www.npmjs.com/package/signalk-virtual-weather-sensors) and [`signalk-nmea2000-emitter-cannon`](https://github.com/NearlCrews/signalk-nmea2000-emitter-cannon).

Find this plugin useful? You can support its continued development by [buying me a coffee](https://www.buymeacoffee.com/nearlcrews).

- [Report a bug](https://github.com/NearlCrews/signalk-openrouter-companion/issues/new?template=bug_report.yml)
- [Request a feature](https://github.com/NearlCrews/signalk-openrouter-companion/issues/new?template=feature_request.yml)
- [Security issues](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/.github/SECURITY.md)
