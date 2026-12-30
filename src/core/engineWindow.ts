import { type EngineBinHistory, type EngineWindowRequest, emptyEngineBins } from './history.js';

export interface TimedValue {
  timestamp: number;
  value: number;
}

// Both raw history readers advance the two metrics through each RPM timestamp
// before adding that RPM sample. The metrics can be sparse independently.
export class EngineWindow {
  private readonly bins: Map<string, EngineBinHistory>;
  private readonly fuelTotals = new Map<string, number>();
  private readonly sogTotals = new Map<string, number>();
  private seenRpm = false;
  fuel: TimedValue | null = null;
  sog: TimedValue | null = null;

  constructor(private readonly request: EngineWindowRequest) {
    this.bins = emptyEngineBins(request);
  }

  addRpm(timestamp: number, rpmHz: number): void {
    this.seenRpm = true;
    const { bins, runningThresholdHz, joinWindowMs } = this.request;
    if (rpmHz < runningThresholdHz) return;
    const key = (bins.find((bin) => rpmHz < bin.maxHz) ?? bins.at(-1))?.key;
    if (!key) return;
    const stats = this.bins.get(key);
    if (!stats) return;

    if (
      this.fuel &&
      this.fuel.timestamp <= timestamp &&
      timestamp - this.fuel.timestamp <= joinWindowMs
    ) {
      stats.fuelCount += 1;
      this.fuelTotals.set(key, (this.fuelTotals.get(key) ?? 0) + this.fuel.value);
    }
    if (
      this.sog &&
      this.sog.timestamp <= timestamp &&
      timestamp - this.sog.timestamp <= joinWindowMs
    ) {
      stats.sogCount += 1;
      this.sogTotals.set(key, (this.sogTotals.get(key) ?? 0) + this.sog.value);
    }
  }

  result(): Map<string, EngineBinHistory> | null {
    if (!this.seenRpm) return null;
    for (const [key, stats] of this.bins) {
      stats.meanFuelRate =
        stats.fuelCount > 0 ? (this.fuelTotals.get(key) ?? 0) / stats.fuelCount : null;
      stats.meanSog = stats.sogCount > 0 ? (this.sogTotals.get(key) ?? 0) / stats.sogCount : null;
    }
    return this.bins;
  }
}
