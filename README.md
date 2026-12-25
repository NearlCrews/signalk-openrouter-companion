# OpenRouter Companion

[![npm version](https://img.shields.io/npm/v/signalk-openrouter-companion.svg)](https://www.npmjs.com/package/signalk-openrouter-companion)
[![npm downloads](https://img.shields.io/npm/dm/signalk-openrouter-companion.svg)](https://www.npmjs.com/package/signalk-openrouter-companion)
[![CI](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/ci.yml/badge.svg)](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/ci.yml)
[![Plugin CI](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/plugin-ci.yml/badge.svg)](https://github.com/NearlCrews/signalk-openrouter-companion/actions/workflows/plugin-ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](https://nodejs.org)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/nearlcrews)

Get local battery alerts and optional [OpenRouter](https://openrouter.ai/)
reports on engine performance, batteries, sensors, and weather in
[Signal K](https://signalk.org/).

> Cloud reports send vessel data to external providers and can incur charges.
> Treat reports as advisory. Keep independent engine monitoring and a hardware
> or battery management system alarm.

## What's new in 0.8.3

- **Receive alerts offline.** Battery threshold crossings and recoveries
  appear immediately, even without internet access or remaining calls.
- **Preview requests.** Inspect the data and provider rules for a report
  before allowing cloud calls.
- **Keep active warnings.** A failed report no longer clears a warning.
  Long requests prioritize engine alerts and flag omitted data.

[Release notes for 0.8.3](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/CHANGELOG.md#v083) · [Full changelog](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/CHANGELOG.md)

## Features

- Choose among seven analyzers, from engine session summaries to an
  optional weather outlook.
- Schedule reports, run them on demand, or trigger them on vessel events.
- Read notifications in the Data Browser and review past reports in the log.
- Set a daily call limit and track token use and estimated costs.

## Screenshots

| Overview | Analyzers | Night |
| :---: | :---: | :---: |
| ![Live plugin status and OpenRouter settings](assets/screenshots/panel-overview.png) | ![Analyzer cards with manual run controls](assets/screenshots/panel-analyzers.png) | ![Status and settings in the night theme](assets/screenshots/panel-overview-night.png) |

## Requirements

- [Signal K server](https://github.com/SignalK/signalk-server) 2.25.0 or newer
  within the 2.x series, and Node.js 22.18+.
- Chromium or Edge 124+, Firefox 146+, or Safari 17.5+ for the panel.
- An OpenRouter API key for cloud reports. Battery aging and engine drift
  reports also require QuestDB or InfluxDB history.

## Installation

In the Signal K admin UI, open the **App Store**, search for **OpenRouter Companion**,
and install the plugin. Restart Signal K if prompted.

To install with npm, run these commands and restart Signal K.

```bash
cd ~/.signalk
npm install signalk-openrouter-companion
```

## Quick start

1. Enable **OpenRouter Companion** in the Signal K plugin settings.
   Select **Local mode** and save without a key.
2. Open an analyzer, choose **Edit prompt**, then **Preview saved request**.
   Review the vessel data that would leave the boat.
3. For cloud reports, enter a key, review the model and daily limit
   (20 analyzer calls by default), and select your history source.
4. Turn off **Local mode** only when ready to send data. Save and check
   the analyzer card for the next report.

## Documentation

- [Settings and analyzers](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/CONFIGURATION.md)
- [Local mode and request privacy](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/CONFIGURATION.md#local-mode-and-request-privacy)
- [History backends](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/CONFIGURATION.md#history-backends)
- [Development](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/docs/DEVELOPMENT.md)

## License

[Apache-2.0](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/LICENSE) · [Third-party notices](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/THIRD_PARTY_NOTICES.md)

## Support

[Report a bug](https://github.com/NearlCrews/signalk-openrouter-companion/issues/new?template=bug_report.yml) · [Request a feature](https://github.com/NearlCrews/signalk-openrouter-companion/issues/new?template=feature_request.yml) · [Security policy](https://github.com/NearlCrews/signalk-openrouter-companion/blob/main/.github/SECURITY.md)

Thanks to [Signal K](https://signalk.org/), [OpenRouter](https://openrouter.ai/), [QuestDB](https://questdb.io/), and [InfluxData](https://www.influxdata.com/).
