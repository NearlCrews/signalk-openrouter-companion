# Configuration

Detailed configuration reference for OpenRouter Companion. For installation and a quick overview, see [README.md](../README.md).

## Default settings

| Setting | Description | Default |
| --- | --- | --- |
| OpenRouter API key | Required for cloud reports. | n/a |
| Model | OpenRouter model slug. | `anthropic/claude-haiku-5.5` |
| Maximum calls per day | Hard cap on analyzer calls per UTC day (1 to 1000). The Test button is rate-limited separately. | 20 |
| History source | Disabled, Signal K server, QuestDB, or InfluxDB (1.x or 2.x) for trend analyzers. | QuestDB, `http://localhost:9000` |
| Analyzers | Enable or disable each of the seven analyzers independently. | six on, `forecast` opt-in |

## Analyzers

| Analyzer | Default behavior |
| --- | --- |
| `maintenance` | Summarizes each engine session when the engine stops. |
| `health` | Reports on each battery bank daily. |
| `alerts` | Reports battery threshold crossings and recoveries locally, even offline. Stable IDs allow NMEA 2000 forwarding. |
| `aging` | Reviews battery capacity loss monthly using 30 and 90 days of history. |
| `drift` | Compares weekly fuel economy and performance by RPM with a 30-day baseline. Requires history. |
| `liveness` | Checks daily for stale inputs and paths with multiple sources. |
| `forecast` | Offers a weather outlook every three hours when enabled. Uses onboard sensors or [Virtual Weather Sensors](https://www.npmjs.com/package/signalk-virtual-weather-sensors). |

See [forecast checks](#forecast-severity-floor-and-corroboration) for the rules that determine warning severity.

## Panel and JSON settings

OpenRouter Companion ships a custom configuration panel inside Signal K Admin that replaces the default JSON Schema form. The panel covers your API key, model selection, daily call cap, history backend, and per-analyzer enable toggles, schedules, and prompts.

Advanced parameters such as engine RPM thresholds, cell-imbalance settle times, trend window lengths, custom cron patterns, and OpenRouter provider routing live in the saved configuration file:

```text
~/.signalk/plugin-config-data/signalk-openrouter-companion.json
```

Restart the plugin (or Signal K Server) after editing that file by hand.

## Local mode and request privacy

Select **Local mode** (`openrouter.localOnly`) and save to start without a key or pause cloud calls. Enabled battery alerts continue. The plugin still buffers inputs and reads configured history for previews. Choose **Disabled** for history to avoid those reads. Turn local mode off and save with a key to resume reports.

Open **Edit prompt** and choose **Preview saved request**. This admin action uses saved settings, even for a disabled analyzer. It shows the JSON body for a manual snapshot and the routing fields left to account or service defaults. It excludes authorization headers. Previews can include source names and notification messages. Keep them private. Closing the drawer discards the preview. Battery alerts show a labeled synthetic crossing. Actual events, later readings and engine sessions may differ. An empty input means a manual run would skip the call.

System and user text together have a 32 KiB limit in UTF-8. System prompts over 28 KiB fail before the call is charged. Raised engine notifications come first. Large inputs show an omission notice, and each bank lists up to 128 cells.

## History backends

The `aging` and `drift` analyzers require historical telemetry, `forecast` uses it as an optional baseline, and the other four analyzers run without any history backend. Select **Disabled**, **Signal K server**, **QuestDB**, or **InfluxDB** in the configuration panel.

### Signal K server

Use this option if the server already records the paths you need through a History API provider.

1. In Signal K Admin, check which history provider is the default and which paths it records for this vessel.
2. In Companion, open **History source** and select **Signal K server**. Leave the database connection details with the server's provider.
3. Choose **Test connection** and save. The test checks that the provider answers a path query. It can pass with no recordings.
4. Preview an analyzer to check the readings available for its time window. A preview works in Local mode without calling OpenRouter.

This setting (`history.source` set to `signalk`) reads existing recordings. It does not start a recorder or copy older data. For accurate sample counts and engine comparisons, use a provider that returns original observations with their timestamps when queried without a resolution. Drift pairs each engine speed with the most recent fuel rate and speed over ground at or before that time, each at most five seconds old. Drift skips a window if the provider reports that it grouped readings into intervals or returned multiple series for a path. Companion cannot detect a provider that silently groups or truncates readings.

Companion checks the provider every minute. While it is unavailable, Aging and Drift skip their reports and Forecast can still use the rolling buffer. Recovery is automatic. To switch back to a direct database connection, select the previous provider and save.

### QuestDB

QuestDB is the default backend (`http://localhost:9000`). Install and enable [`signalk-questdb`](https://www.npmjs.com/package/signalk-questdb) before selecting QuestDB. Use the panel's test button to confirm connectivity from the Signal K server.

### InfluxDB 1.x

Select **InfluxDB** (version 1) and enter the server URL, database name, and any username and password configured in [`signalk-to-influxdb`](https://www.npmjs.com/package/signalk-to-influxdb). The provider queries the writer's measurement-per-Signal-K-path layout, numeric `value` field, and `context` tag for this vessel.

### InfluxDB 2.x

Configure [`signalk-to-influxdb2`](https://www.npmjs.com/package/signalk-to-influxdb2) first so its DBRP mapping is available, then select **InfluxDB** (version 2) in the panel:

- Enter the DBRP database name.
- Enter an InfluxDB API token in the **password** field.
- Leave **username** blank to use token authentication, or enter a v1-compatible username to use Basic authentication with the token as its password.

The provider reads the writer's numeric `value` field and `self=true` tag through InfluxDB 2.x's InfluxQL compatibility API. It does not require Flux access or a second time-series database.

## Advanced OpenRouter routing

Edit the `openrouter` block in `~/.signalk/plugin-config-data/signalk-openrouter-companion.json` to control fallback models and provider routing. If you leave `provider` unset, your OpenRouter account settings govern where prompts are routed and how long providers retain them, which matters because prompts contain vessel telemetry.

| Key | Meaning | Default |
| --- | --- | --- |
| `fallbackModels` | Ordered list of model slugs to try if the primary model is unavailable. | none |
| `provider.sort` | Routing preference: `price`, `throughput`, or `latency`. | unset |
| `provider.maxPrice` | Per-call price ceiling. `prompt` and `completion` are USD per million tokens; `request` is a flat USD per request. | unset |
| `provider.allowFallbacks` | When `false`, a run fails rather than substituting another provider. | unset (OpenRouter default: `true`) |
| `provider.dataCollection` | Set to `deny` to route only to providers that do not retain request data. Also configurable in the panel. | unset (OpenRouter default: `allow`) |
| `provider.zdr` | Require zero-data-retention providers. | unset (OpenRouter default: `false`) |

Example JSON fragment:

```json
{
  "openrouter": {
    "model": "anthropic/claude-haiku-5.5",
    "fallbackModels": ["openai/gpt-4o-mini"],
    "provider": {
      "sort": "price",
      "dataCollection": "deny",
      "zdr": true
    }
  }
}
```

### Cost tracking and Bring-Your-Own-Key

Token use and estimated cost per UTC day appear in the panel status block, and each run's model, token count, and cost are appended to `reports.jsonl` in the plugin's data directory.

The reported cost is OpenRouter's `usage.cost` field. If you use a Bring-Your-Own-Key provider, `usage.cost` reflects only OpenRouter's fee rather than the upstream provider charge, so it understates your true spend.

### HTTP 503 overload vs. routing failures

Tight routing settings (a low `maxPrice`, `dataCollection: deny`, `zdr: true`, or `allowFallbacks: false`) can leave no eligible provider. OpenRouter reports that condition with HTTP 503, the same status code it uses for an overloaded provider.

The plugin distinguishes the two from the error body:

- **Overloaded provider (503):** retried using the same backoff ladder as a rate limit, honoring `Retry-After` up to one minute.
- **Routing failure (503):** not retried. The run fails fast with OpenRouter's routing message, and the failure report reminds you to review `openrouter.provider.*` and your model list.

## Analyzer notifications and NMEA 2000 forwarding

### Report and alert paths

- Narrative analyzers (`maintenance`, `health`, `aging`, `drift`, `liveness`, and `forecast`) publish reports on `notifications.openrouter-companion.<id>.report`.
- The `alerts` analyzer publishes per-bank threshold crossings on `notifications.electrical.batteries.<bankId>.<kind>` with an explicit alert state and a stable `alertId`.
- Every run is appended to `reports.jsonl` in the plugin data directory. When the file exceeds 8 MB it rotates to `reports.jsonl.1`.

### Forecast severity floor and corroboration

The `forecast` analyzer asks the model for a machine-readable severity grade (`severe`, `moderate`, `minor`, or `none`) ahead of the prose summary. Its `severityFloor` dropdown controls when an outlook escalates above `state: nominal`:

| Dropdown label | Config value | Escalates when grade is |
| --- | --- | --- |
| Severe only | `severe` | `severe` |
| Moderate and up | `moderate` | `severe`, `moderate` |
| Any deterioration | `minor` | `severe`, `moderate`, `minor` |

Mapped Signal K states are `alarm` (`severe`), `warn` (`moderate`), and `alert` (`minor`). A grade above `alert` sounds an audible cue only when observed pressure, wind, or dew point trends corroborate it; an uncorroborated grade is capped at `alert` and published visual only. A reply missing a valid severity grade is written to `reports.jsonl` without clearing an active weather warning.

### NMEA 2000 alert forwarding

Signal K notifications from `alerts` carry stable alert ids that a co-installed [`signalk-nmea2000-emitter-cannon`](https://github.com/NearlCrews/signalk-nmea2000-emitter-cannon) can forward to a chartplotter as NMEA 2000 Alert PGNs 126983 and 126985. Narrative reports published at `state: nominal` stay informational and do not trigger alert PGNs.

### Battery alert budget and safety

> [!IMPORTANT]
> Each battery crossing raises a local alert immediately. A recovery clears the same path even during an outage or while a model call is in progress. In cloud mode an available budget allows a dated explanation in `reports.jsonl`. A late or failed explanation cannot change the alert. Keep an independent hardware or BMS alarm.

## Themes

The configuration panel uses `signalk-nearlcrews-ui` and supports **Match Admin** (follows an explicit host theme, otherwise Light), **Match device** (follows the operating-system preference), Light, Dark, and Night. Explicit choices persist across panels that share the library. Night changes only the plugin panel, not the surrounding Signal K Admin chrome.
