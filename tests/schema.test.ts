import { describe, expect, it } from 'vitest';
import { MAX_CALLS_PER_DAY_CEILING } from '../src/callBudget.js';
import {
  buildSchema,
  buildUiSchema,
  cronPatternSchema,
  type EnabledGatedNode,
  type TriggerSchemaNode,
} from '../src/schema.js';
import { ANALYZER_BOUNDS, DEFAULT_OPTIONS, mergeWithDefaults } from '../src/types.js';

/**
 * Index into a Record by key, asserting the key is present. Narrows away the
 * `| undefined` that noUncheckedIndexedAccess adds to every index access, so
 * the tests read the known schema shape without scattered non-null assertions.
 */
function at<T>(record: Record<string, T>, key: string): T {
  const value = record[key];
  if (value === undefined) throw new Error(`missing key: ${key}`);
  return value;
}

/**
 * Walks into the enabled-true branch of a `dependencies.enabled.oneOf` block.
 * Locates the branch by predicate rather than by index so the test still
 * targets the right branch if the order of the two oneOf entries ever flips.
 */
function enabledTrueBranch(node: EnabledGatedNode | Record<string, unknown>): {
  properties: Record<string, Record<string, unknown>>;
} {
  const deps = (node as EnabledGatedNode).dependencies;
  const branch = deps.enabled.oneOf.find(
    (b) => (b.properties.enabled as { const: boolean }).const === true,
  );
  if (!branch) throw new Error('enabled-true branch not found');
  return branch as { properties: Record<string, Record<string, unknown>> };
}

describe('schema', () => {
  it('allows local mode without a key and exposes no output config (the dead notificationPath/State knobs were removed in the notification-PGN-alignment pass)', () => {
    const s = buildSchema();
    expect(s.type).toBe('object');
    // No outer title: the SK admin UI wrapper drops it. The user-facing copy
    // lives in the inner description, which IS rendered as the form preamble.
    expect(typeof s.description).toBe('string');
    const openrouter = s.properties.openrouter as {
      required: string[];
      properties: Record<string, Record<string, unknown>>;
    };
    expect(openrouter).toMatchObject({
      anyOf: [
        { required: ['apiKey'] },
        { required: ['localOnly'], properties: { localOnly: { const: true } } },
      ],
    });
    // output/* schema is gone now: every analyzer owns its own publish path
    // and state via publishOutput.
    expect(s.properties.output).toBeUndefined();
  });

  it('builds with no shared object references so the SignalK plugin-ci circular-reference check passes', () => {
    // The plugin packaging check walks the schema with a single seen-set and
    // reports any object encountered twice as a circular reference, so the cron
    // preset arrays must be rebuilt per analyzer node, never shared.
    const s = buildSchema();
    const seen = new Set<object>();
    const shared: string[] = [];
    const walk = (value: unknown, path: string): void => {
      if (value === null || typeof value !== 'object') return;
      if (seen.has(value)) {
        shared.push(path);
        return;
      }
      seen.add(value);
      for (const [key, child] of Object.entries(value)) walk(child, `${path}.${key}`);
    };
    walk(s, 'schema');
    expect(shared).toEqual([]);
  });

  it('hides analyzer detail fields behind a dependencies.enabled gate', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: { maintenance: EnabledGatedNode };
    };
    const maintenance = analyzers.properties.maintenance;
    expect(maintenance.dependencies).toBeDefined();
    expect(Array.isArray(maintenance.dependencies.enabled.oneOf)).toBe(true);
    expect(maintenance.dependencies.enabled.oneOf).toHaveLength(2);

    const onBranch = enabledTrueBranch(maintenance);
    expect(onBranch.properties.triggers).toBeDefined();
    expect(onBranch.properties.engineStopRpmHzThreshold).toBeDefined();
    expect(onBranch.properties.extraWatchedPaths).toBeDefined();
  });

  it('hides health + alerts detail fields behind a dependencies.enabled gate', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: { health: EnabledGatedNode; alerts: EnabledGatedNode };
    };

    const healthOn = enabledTrueBranch(analyzers.properties.health);
    expect(healthOn.properties.triggers).toBeDefined();

    const alertsOn = enabledTrueBranch(analyzers.properties.alerts);
    expect(alertsOn.properties.triggers).toBeDefined();
    expect(alertsOn.properties.lowSocPercent).toBeDefined();
    expect(alertsOn.properties.cellImbalanceV).toBeDefined();
  });

  it('reveals only the selected history provider settings', () => {
    const s = buildSchema();
    const history = s.properties.history as {
      properties: { source: { enum: string[]; enumNames: string[] } };
      dependencies: {
        source: {
          oneOf: Array<{ properties: Record<string, Record<string, unknown>> }>;
        };
      };
    };
    expect(history.properties.source.enum).toEqual(['none', 'signalk', 'questdb', 'influxdb']);
    expect(history.properties.source.enumNames).toEqual([
      'Disabled',
      'Signal K server',
      'QuestDB',
      'InfluxDB',
    ]);
    const branchFor = (source: string) => {
      const branch = history.dependencies.source.oneOf.find(
        (candidate) => (candidate.properties.source as { const?: string }).const === source,
      );
      if (!branch) throw new Error(`history branch not found: ${source}`);
      return branch.properties;
    };
    expect(branchFor('none').questdb).toBeUndefined();
    expect(branchFor('none').influxdb).toBeUndefined();
    expect(branchFor('signalk')).toEqual({ source: { const: 'signalk' } });
    const questdb = branchFor('questdb').questdb as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(questdb.required).toEqual(['url']);
    expect(questdb.properties.url).toBeDefined();
    const influxdb = branchFor('influxdb').influxdb as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(influxdb.required).toEqual(['version', 'url', 'database']);
    expect(influxdb.properties.password).toBeDefined();
  });

  it('exposes a triggers block on the maintenance analyzer (enabled-true branch)', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: { maintenance: EnabledGatedNode };
    };
    const onBranch = enabledTrueBranch(analyzers.properties.maintenance);
    const triggers = onBranch.properties.triggers as unknown as TriggerSchemaNode;
    expect(triggers.type).toBe('object');
    expect(triggers.title).toBe('When to run');

    const cronProps = triggers.properties.cron.properties;
    expect(cronProps.enabled.default).toBe(false);
    const cronOn = enabledTrueBranch(triggers.properties.cron);
    // pattern is now a plain enum-string schema; not gated by an `enabled`
    // sub-branch and not surfaced as a timezone field.
    expect((cronOn.properties.pattern as { type: unknown }).type).toBe('string');
    expect(cronOn.properties.timezone).toBeUndefined();

    const putProps = triggers.properties.put.properties;
    expect(putProps.enabled.default).toBe(true);
    // PUT path is not stored in the cfg shape; the description states the
    // fixed convention, permission boundary, and budget effect.
    expect(putProps.enabled.description).toBe(
      'PUT to plugins.openrouter-companion.<analyzer-id>.run to fire on demand. Each trigger consumes the shared OpenRouter budget and is available to clients with Signal K write permission.',
    );

    const events = triggers.properties.events as NonNullable<
      TriggerSchemaNode['properties']['events']
    > & {
      items: { enum?: string[] };
      default: string[];
    };
    expect(events.type).toBe('array');
    expect(events.uniqueItems).toBe(true);
    expect(events.items.enum).toEqual(['engine-stop']);
    expect(events.default).toEqual(['engine-stop']);
  });

  it('exposes the liveness analyzer with a staleness threshold field', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: Record<string, EnabledGatedNode>;
    };
    expect(analyzers.properties.liveness).toBeDefined();
    const onBranch = enabledTrueBranch(at(analyzers.properties, 'liveness'));
    expect(onBranch.properties.triggers).toBeDefined();
    expect(onBranch.properties.stalenessThresholdSec).toBeDefined();
  });

  it('renders cron.pattern as a clean enum + enumNames dropdown', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: Record<string, EnabledGatedNode>;
    };
    for (const name of ['maintenance', 'health', 'alerts']) {
      const onBranch = enabledTrueBranch(at(analyzers.properties, name));
      const triggers = onBranch.properties.triggers as unknown as TriggerSchemaNode;
      const cronOn = enabledTrueBranch(triggers.properties.cron);
      const pattern = cronOn.properties.pattern as {
        type: string;
        enum: string[];
        enumNames: string[];
        default: string;
      };
      // anyOf was producing a doubled control in the SK admin UI because the
      // freeform branch (`{ type: 'string' }` with no `const`) caused rjsf to
      // fall back to rendering BOTH the underlying StringField input AND the
      // AnyOfField selector. enum + enumNames produces a single clean select.
      expect(pattern.type).toBe('string');
      expect(Array.isArray(pattern.enum)).toBe(true);
      expect(pattern.enum.length).toBeGreaterThanOrEqual(7);
      expect(pattern.enum).toEqual(expect.arrayContaining(['0 8 * * *', '0 */3 * * *']));
      expect(pattern.enumNames.length).toBe(pattern.enum.length);
      expect(pattern.enumNames[0]).toBe('Hourly');
      // No `anyOf`: that's the whole point of this refactor.
      expect((cronOn.properties.pattern as { anyOf?: unknown }).anyOf).toBeUndefined();
    }
  });

  it('keeps a preset cron default in the enum without widening', () => {
    // Health analyzer ships with '0 8 * * *' which IS a preset, so the enum
    // is the unmodified preset list and no 'Custom:' entry is added.
    const s = buildSchema();
    const health = s.properties.analyzers as { properties: { health: EnabledGatedNode } };
    const healthOn = enabledTrueBranch(health.properties.health);
    const healthTriggers = healthOn.properties.triggers as unknown as TriggerSchemaNode;
    const healthCronOn = enabledTrueBranch(healthTriggers.properties.cron);
    const healthPattern = healthCronOn.properties.pattern as {
      enum: string[];
      enumNames: string[];
      default: string;
    };
    expect(healthPattern.default).toBe('0 8 * * *');
    expect(healthPattern.enum).toContain('0 8 * * *');
    expect(healthPattern.enumNames.length).toBe(healthPattern.enum.length);
    expect(healthPattern.enumNames.some((n) => n.startsWith('Custom:'))).toBe(false);
  });

  it('widens the cron enum to include a non-preset default pattern', () => {
    // Every shipped analyzer default is a preset, so the widening branch is
    // exercised directly: cronPatternSchema appends a default that is not in
    // the shared preset list (e.g. a hand-edited cron persisted in the JSON
    // config) with a 'Custom:' label so the rjsf dropdown never blanks.
    const custom = '15 3 */2 * *';
    const pattern = cronPatternSchema(custom) as {
      enum: string[];
      enumNames: string[];
      default: string;
    };
    expect(pattern.default).toBe(custom);
    expect(pattern.enum).toContain(custom);
    expect(pattern.enumNames[pattern.enum.indexOf(custom)]).toBe(`Custom: ${custom}`);
    expect(pattern.enumNames.length).toBe(pattern.enum.length);
  });

  it('exposes openrouter fallbackModels and provider in the schema', () => {
    const s = buildSchema();
    const or = (s.properties.openrouter as { properties: Record<string, Record<string, unknown>> })
      .properties;
    expect(at(or, 'fallbackModels').type).toBe('array');
    expect(at(or, 'provider').type).toBe('object');
    const pp = at(or, 'provider').properties as Record<string, Record<string, unknown>>;
    expect(at(pp, 'dataCollection').enum).toEqual(['allow', 'deny']);
    expect(at(pp, 'sort').enum).toEqual(['price', 'throughput', 'latency']);
  });

  it('exposes the forecast analyzer with a severity-floor enum dropdown', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: Record<string, EnabledGatedNode>;
    };
    expect(analyzers.properties.forecast).toBeDefined();
    const onBranch = enabledTrueBranch(at(analyzers.properties, 'forecast'));
    expect(onBranch.properties.triggers).toBeDefined();
    const severityFloor = onBranch.properties.severityFloor as {
      type: string;
      enum: string[];
      enumNames: string[];
      default: string;
    };
    expect(severityFloor.type).toBe('string');
    expect(severityFloor.enum).toEqual(['severe', 'moderate', 'minor']);
    expect(severityFloor.enumNames).toEqual([
      'Severe only',
      'Moderate and up',
      'Any deterioration',
    ]);
    expect(severityFloor.default).toBe('moderate');
  });

  it('uiSchema marks apiKey as password and drops the advanced-fields list entirely', () => {
    const u = buildUiSchema() as Record<string, Record<string, unknown>>;
    const openrouter = u.openrouter as Record<string, Record<string, unknown>>;
    expect(at(openrouter, 'apiKey')['ui:widget']).toBe('password');
    // Advanced openrouter fields (baseUrl, requestTimeoutMs) are now dropped
    // from the schema entirely rather than hidden via ui:widget, because
    // 'hidden' does not fully hide a field in the SK admin UI (the custom
    // FieldTemplate ignores rjsf's `hidden` prop and still renders the label
    // and wrapper). mergeWithDefaults fills in the runtime values.
    expect(openrouter.baseUrl).toBeUndefined();
    expect(openrouter.requestTimeoutMs).toBeUndefined();
    // The output/* uiSchema block is gone alongside its schema counterpart.
    expect(u.output).toBeUndefined();
    const history = at(u, 'history') as Record<string, Record<string, Record<string, unknown>>>;
    expect(at(at(history, 'influxdb'), 'password')['ui:widget']).toBe('password');
  });

  it('uiSchema renders events as checkboxes with humanized labels, omitting events for analyzers without any', () => {
    const u = buildUiSchema() as Record<string, unknown>;
    const analyzers = u.analyzers as Record<string, Record<string, Record<string, unknown>>>;

    const maintEvents = at(at(analyzers, 'maintenance'), 'triggers').events as Record<
      string,
      unknown
    >;
    expect(maintEvents['ui:widget']).toBe('checkboxes');
    expect(maintEvents['ui:enumNames']).toEqual(['Engine session ended']);

    const alertsEvents = at(at(analyzers, 'alerts'), 'triggers').events as Record<string, unknown>;
    expect(alertsEvents['ui:widget']).toBe('checkboxes');
    expect(alertsEvents['ui:enumNames']).toEqual([
      'Low SoC: bank entered low state',
      'Low SoC: bank recovered',
      'Cell imbalance detected',
      'Cell imbalance cleared',
    ]);

    // health has no supported events: the events field is omitted from the
    // schema entirely so there is no uiSchema entry for it either.
    expect(at(at(analyzers, 'health'), 'triggers').events).toBeUndefined();
  });

  it('schema omits the events field for analyzers with no supported events', () => {
    const s = buildSchema();
    const analyzers = s.properties.analyzers as {
      properties: { health: EnabledGatedNode };
    };
    const healthOn = enabledTrueBranch(analyzers.properties.health);
    const healthTriggers = healthOn.properties.triggers as unknown as TriggerSchemaNode;
    expect(healthTriggers.properties.events).toBeUndefined();
  });

  it('uiSchema sets ui:order on every analyzer with enabled first', () => {
    const u = buildUiSchema() as Record<string, unknown>;
    const analyzers = u.analyzers as Record<string, Record<string, unknown>>;
    for (const name of ['maintenance', 'health', 'alerts']) {
      const order = at(analyzers, name)['ui:order'] as string[];
      expect(Array.isArray(order)).toBe(true);
      expect(order[0]).toBe('enabled');
      expect(order[1]).toBe('triggers');
    }
  });
});

describe('mergeWithDefaults', () => {
  it('normalizes malformed saved OpenRouter settings before constructing the client and analyzers', () => {
    const cfg = mergeWithDefaults({
      openrouter: {
        apiKey: '   ',
        fallbackModels: [false, null, 'vendor/model'],
        requestTimeoutMs: 1000.5,
      },
      analyzers: { health: { customSystemPrompt: 42 } },
    } as never);
    expect(cfg.openrouter.apiKey).toBe('');
    expect(cfg.openrouter.fallbackModels).toEqual(['vendor/model']);
    expect(cfg.openrouter.requestTimeoutMs).toBe(1000);
    expect(cfg.analyzers.health.customSystemPrompt).toBeUndefined();
    const bad = mergeWithDefaults({
      openrouter: { fallbackModels: 'oops', requestTimeoutMs: 2 ** 31 },
    } as never);
    expect(bad.openrouter.fallbackModels).toBeUndefined();
    expect(bad.openrouter.requestTimeoutMs).toBe(DEFAULT_OPTIONS.openrouter.requestTimeoutMs);
  });

  it('snaps a whole-number bounded setting to the nearest bound the schema advertises', () => {
    const r = mergeWithDefaults({
      analyzers: {
        aging: { shortWindowDays: 1, longWindowDays: 5000 },
        drift: { baselineDays: 2 },
        liveness: { stalenessThresholdSec: 5 },
        forecast: { severityFloor: 'catastrophic' },
      },
    } as never);
    expect(r.analyzers.aging.shortWindowDays).toBe(ANALYZER_BOUNDS.aging.shortWindowDays.min);
    expect(r.analyzers.aging.longWindowDays).toBe(ANALYZER_BOUNDS.aging.longWindowDays.max);
    expect(r.analyzers.drift.baselineDays).toBe(ANALYZER_BOUNDS.drift.baselineDays.min);
    expect(r.analyzers.liveness.stalenessThresholdSec).toBe(
      ANALYZER_BOUNDS.liveness.stalenessThresholdSec.min,
    );
    // A floor off the preset scale falls back to the default, not to a bound.
    expect(r.analyzers.forecast.severityFloor).toBe(
      DEFAULT_OPTIONS.analyzers.forecast.severityFloor,
    );
  });

  it('falls back to the default for a fractional threshold outside its bounds', () => {
    const r = mergeWithDefaults({
      analyzers: {
        maintenance: { engineStopSettleSeconds: 0 },
        alerts: { lowSocPercent: 150, cellImbalanceV: 0.0005, socExitHysteresis: 0 },
      },
    } as never);
    const da = DEFAULT_OPTIONS.analyzers;
    expect(r.analyzers.maintenance.engineStopSettleSeconds).toBe(
      da.maintenance.engineStopSettleSeconds,
    );
    expect(r.analyzers.alerts.lowSocPercent).toBe(da.alerts.lowSocPercent);
    expect(r.analyzers.alerts.cellImbalanceV).toBe(da.alerts.cellImbalanceV);
    expect(r.analyzers.alerts.socExitHysteresis).toBe(da.alerts.socExitHysteresis);
  });

  it('falls back to the default for a non-numeric bounded setting', () => {
    const r = mergeWithDefaults({
      analyzers: { aging: { shortWindowDays: 'soon' }, liveness: { stalenessThresholdSec: null } },
    } as never);
    expect(r.analyzers.aging.shortWindowDays).toBe(DEFAULT_OPTIONS.analyzers.aging.shortWindowDays);
    expect(r.analyzers.liveness.stalenessThresholdSec).toBe(
      DEFAULT_OPTIONS.analyzers.liveness.stalenessThresholdSec,
    );
  });

  it('returns full defaults when input is undefined', () => {
    const r = mergeWithDefaults(undefined);
    expect(r.openrouter.apiKey).toBe('');
    expect(r.analyzers.maintenance.minSessionSeconds).toBe(60);
    expect(r.analyzers.maintenance.triggers.cron.enabled).toBe(false);
    expect(r.analyzers.maintenance.triggers.put.enabled).toBe(true);
    expect(r.analyzers.maintenance.triggers.events).toEqual(['engine-stop']);
    expect(r.history).toEqual(DEFAULT_OPTIONS.history);
  });

  it('overrides only provided values', () => {
    const r = mergeWithDefaults({ openrouter: { apiKey: 'sk-x' } as never });
    expect(r.openrouter.apiKey).toBe('sk-x');
    expect(r.openrouter.model).toBe('anthropic/claude-haiku-5.5');
  });

  it('deep-merges history settings and migrates the legacy QuestDB block', () => {
    const influx = mergeWithDefaults({
      history: {
        source: 'influxdb',
        influxdb: { version: '2', database: 'boat', password: 'token' },
      },
    } as never);
    expect(influx.history.source).toBe('influxdb');
    expect(influx.history.influxdb).toEqual({
      ...DEFAULT_OPTIONS.history.influxdb,
      version: '2',
      database: 'boat',
      password: 'token',
    });
    expect(influx.history.questdb).toEqual(DEFAULT_OPTIONS.history.questdb);

    const disabledLegacy = mergeWithDefaults({
      questdb: { enabled: false, url: 'http://legacy:9000' },
    } as never);
    expect(disabledLegacy.history.source).toBe('none');
    expect(disabledLegacy.history.questdb.url).toBe('http://legacy:9000');

    const enabledLegacy = mergeWithDefaults({
      questdb: { enabled: true, url: 'http://legacy:9000' },
    } as never);
    expect(enabledLegacy.history.source).toBe('questdb');
    expect(enabledLegacy.history.questdb.url).toBe('http://legacy:9000');
  });

  it('honors the native provider with no database settings and preserves the legacy URL', () => {
    const result = mergeWithDefaults({
      history: { source: 'signalk' },
      questdb: { enabled: false, url: 'http://legacy:9000' },
    });
    expect(result.history.source).toBe('signalk');
    expect(result.history.questdb.url).toBe('http://legacy:9000');
  });

  it('normalizes malformed history settings from hand-edited JSON', () => {
    const result = mergeWithDefaults({
      history: {
        source: 'unknown',
        questdb: { url: 9000 },
        influxdb: {
          version: '3',
          url: null,
          database: 42,
          username: false,
          password: { token: 'not-a-string' },
        },
      },
    } as never);

    expect(result.history).toEqual(DEFAULT_OPTIONS.history);
  });

  it('deep-merges the triggers block', () => {
    const r = mergeWithDefaults({
      analyzers: {
        maintenance: {
          triggers: {
            cron: { enabled: true, pattern: '0 8 * * *' },
          },
        },
      },
    } as never);
    expect(r.analyzers.maintenance.triggers.cron.enabled).toBe(true);
    expect(r.analyzers.maintenance.triggers.cron.pattern).toBe('0 8 * * *');
    expect(r.analyzers.maintenance.triggers.cron.timezone).toBe('');
    expect(r.analyzers.maintenance.triggers.put.enabled).toBe(true);
    // PUT path is not stored on the cfg shape; it is derived from the
    // analyzer id at registration time (see pluginPutPath in core/paths.ts).
    expect(r.analyzers.maintenance.triggers.events).toEqual(['engine-stop']);
  });

  it('merges the forecast analyzer including its severityFloor', () => {
    const r = mergeWithDefaults(undefined);
    expect(r.analyzers.forecast.enabled).toBe(false);
    expect(r.analyzers.forecast.severityFloor).toBe('moderate');
    expect(r.analyzers.forecast.triggers.cron.pattern).toBe('0 */3 * * *');

    const overridden = mergeWithDefaults({
      analyzers: { forecast: { severityFloor: 'severe' } },
    } as never);
    expect(overridden.analyzers.forecast.severityFloor).toBe('severe');
    // Untouched trigger fields fall back to defaults.
    expect(overridden.analyzers.forecast.triggers.cron.enabled).toBe(true);
  });

  it('preserves openrouter.fallbackModels and provider through mergeWithDefaults', () => {
    const r = mergeWithDefaults({
      openrouter: {
        fallbackModels: ['openai/gpt-5-mini'],
        provider: { dataCollection: 'deny', sort: 'price' },
      },
    } as never);
    expect(r.openrouter.fallbackModels).toEqual(['openai/gpt-5-mini']);
    expect(r.openrouter.provider).toEqual({ dataCollection: 'deny', sort: 'price' });
  });

  it('normalizes safe OpenRouter base URLs and rejects unsafe ones', () => {
    const valid = mergeWithDefaults({
      openrouter: { baseUrl: 'https://user:secret@router.example.com/api/v1/' },
    } as never);
    expect(valid.openrouter.baseUrl).toBe('https://router.example.com/api/v1');

    for (const baseUrl of [
      'http://router.example.com/api/v1',
      'https://router.example.com/api/v1?token=secret',
      'not a URL',
    ]) {
      const result = mergeWithDefaults({ openrouter: { baseUrl } } as never);
      expect(result.openrouter.baseUrl).toBe(DEFAULT_OPTIONS.openrouter.baseUrl);
    }
  });

  it('falls back to the shipped model slug when the configured one is blank', () => {
    // A blank slug reaches OpenRouter as a 400 on every run, each one recording
    // a budget call and publishing a failure while the status banner still
    // reads "Running": a day's cap spent on nothing.
    for (const model of ['', '   ']) {
      const r = mergeWithDefaults({ openrouter: { model } } as never);
      expect(r.openrouter.model).toBe(DEFAULT_OPTIONS.openrouter.model);
    }
    expect(mergeWithDefaults({ openrouter: { model: '  x/y  ' } } as never).openrouter.model).toBe(
      'x/y',
    );
  });

  it('bounds maxCallsPerDay at both ends and truncates a fraction', () => {
    // The daily cap is the only hard spend bound in the plugin, so it needs a
    // ceiling as much as a floor, and a count has no fractional part.
    expect(
      mergeWithDefaults({ openrouter: { maxCallsPerDay: 1e9 } } as never).openrouter.maxCallsPerDay,
    ).toBe(MAX_CALLS_PER_DAY_CEILING);
    expect(
      mergeWithDefaults({ openrouter: { maxCallsPerDay: 20.7 } } as never).openrouter
        .maxCallsPerDay,
    ).toBe(20);
    expect(
      mergeWithDefaults({ openrouter: { maxCallsPerDay: 0 } } as never).openrouter.maxCallsPerDay,
    ).toBe(DEFAULT_OPTIONS.openrouter.maxCallsPerDay);
  });

  it('rejects a cron pattern that is not five fields', () => {
    // Croner accepts a 6-field pattern with a leading seconds column, so an
    // unvalidated '* * * * * *' from a hand-edited config fires every second
    // and empties the daily cap in under a minute.
    const r = mergeWithDefaults({
      analyzers: { health: { triggers: { cron: { enabled: true, pattern: '* * * * * *' } } } },
    } as never);
    expect(r.analyzers.health.triggers.cron.pattern).toBe(
      DEFAULT_OPTIONS.analyzers.health.triggers.cron.pattern,
    );
    // A real five-field pattern is untouched.
    const kept = mergeWithDefaults({
      analyzers: { health: { triggers: { cron: { enabled: true, pattern: '15 6 * * 1' } } } },
    } as never);
    expect(kept.analyzers.health.triggers.cron.pattern).toBe('15 6 * * 1');
  });

  it('preserves user-provided events and other fields', () => {
    const r = mergeWithDefaults({
      analyzers: {
        maintenance: {
          minSessionSeconds: 120,
          triggers: { events: [] },
        },
      },
    } as never);
    expect(r.analyzers.maintenance.minSessionSeconds).toBe(120);
    expect(r.analyzers.maintenance.triggers.events).toEqual([]);
  });
});
