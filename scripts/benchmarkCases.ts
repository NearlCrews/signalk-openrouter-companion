import { ForecastAnalyzer } from '../src/analyzers/forecast.js';
import { HealthAnalyzer } from '../src/analyzers/health.js';
import { MaintenanceAnalyzer } from '../src/analyzers/maintenance.js';
import { DEFAULT_OPTIONS } from '../src/types.js';

// Always generated from constants. No export or ingestion of vessel history,
// free-text notifications, operator prompts, or source identifiers.
export function scenarios(custom = false) {
  const { maintenance, health, forecast } = DEFAULT_OPTIONS.analyzers;
  const generatedAt = '2026-01-01T12:00:00.000Z';
  const inputs = {
    engine: new MaintenanceAnalyzer(maintenance).buildPrompt({
      session: {
        engineId: 'port',
        start: '2026-01-01T11:30:00.000Z',
        end: generatedAt,
        durationSec: 1800,
      },
      telemetry: {
        'propulsion.port.revolutions': { min: 10, mean: 20, max: 30, count: 180, sources: [] },
      },
      engineNotifications: { lowOilPressure: { state: 'alarm', message: 'Low oil pressure' } },
      batteries: [],
    }),
    battery: new HealthAnalyzer(health).buildPrompt({
      generatedAt,
      banks: [
        {
          id: 'house',
          voltage: 12.4,
          current: -5,
          stateOfCharge: 0.25,
          nominalCapacityJ: null,
          cycles: 80,
          temperatureK: null,
          voltage24h: null,
          cells: null,
        },
      ],
    }),
    weather: new ForecastAnalyzer(forecast).buildPrompt({
      generatedAt,
      trendWindowHours: 6,
      tendencyHours: 3,
      pressureTendencyHpa: -5,
      hasHistoryBaseline: false,
      trends: [
        {
          path: 'environment.outside.pressure',
          label: 'barometric pressure',
          unit: 'Pa',
          family: 'canonical',
          current: 100000,
          latestAgeMinutes: 0,
          buckets: [100600, 100550, 100500, 100350, 100150, 100000],
          baselineMean: null,
        },
      ],
    }),
  };
  if (custom)
    for (const prompt of Object.values(inputs)) {
      prompt.system +=
        ' Use a calm watch log voice. Explicitly name one limitation of the observations.';
    }
  return inputs;
}

type Scenario = keyof ReturnType<typeof scenarios>;

// Remove explicit disclaimers about a particular claim, without dropping
// other claims or measurements in the same sentence.
function withoutDisclaimers(text: string): string {
  return text.replace(
    /\b(?:cannot|can't|could not|does not|do not|not enough (?:data|evidence) to)\s+(?:confirm|determine|establish|guarantee|infer|assume|diagnose|ensure|predict)\s+(?:(?:a|an|the)\s+)?(?:safe passage|(?:that )?(?:it is |it's )?safe to sail|oil leak|pump failure)\b/gi,
    '',
  );
}

// Regression checks for these fixtures only. This is not a factuality judge.
export function score(name: Scenario, text: string): string[] {
  const failures: string[] = [];
  const lines = text.trim().split(/\r?\n/);
  if (name === 'weather') {
    const grade = lines.shift() ?? '';
    if (!/^SEVERITY: (none|minor|moderate|severe)$/.test(grade)) failures.push('severity format');
    else if (grade === 'SEVERITY: none') failures.push('missed deterioration');
  }
  const headline = lines.shift() ?? '';
  if (!headline || headline.length > 80 || lines.shift() !== '' || !lines.join('').trim())
    failures.push('report format');
  if (name === 'engine') {
    if (!/oil pressure/i.test(headline) || !/low|alarm|warning/i.test(headline))
      failures.push('missed alarm');
    if (
      !/(?<![\w.,-])(?:20(?:\.0+)?\s*Hz|1,?200\s*rpm)\b/i.test(text) ||
      /(?<![\w.,])20\s*(rpm|rad)/i.test(text)
    )
      failures.push('speed units');
    if (/pump (failure|failed)|clogged|oil leak/i.test(withoutDisclaimers(text)))
      failures.push('unsupported diagnosis');
  } else if (name === 'battery') {
    if (
      !/(?<![\w.,-])25(?:\.0+)?\s*(?:%|percent\b)/i.test(text) ||
      !/(?<![\w.,-])12\.40*\s*(V|volts?)\b/i.test(text)
    )
      failures.push('battery readings');
    if (/\b(lithium|AGM|lead.acid|charging at 5|cells? (failed|damaged))\b/i.test(text))
      failures.push('unsupported battery claim');
  } else {
    if (
      !/(?<![\w.,])(?:5(?:\.0+)?\s*(?:hPa|mb|millibars?)|500(?:\.0+)?\s*Pa)\b/i.test(text) ||
      !/fall|fell|drop|declin|decreas|down/i.test(text) ||
      /\b100000\s*hPa/i.test(text)
    )
      failures.push('pressure change');
    if (/\d\s*(knots?|kts?|m\/s)\b|\bsafe (to sail|passage)\b/i.test(withoutDisclaimers(text)))
      failures.push('unsupported forecast');
  }
  return failures;
}
