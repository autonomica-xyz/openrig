/**
 * Off-peak scheduling domain: UTC window evaluation, cost-aware queue scheduling
 * and dispatch-guard verdicts for OpenRig work items.
 *
 * Zero dependencies (Node built-ins only). All window math is minute-accurate UTC.
 *
 * Verified pricing model (Dec 2026):
 *  - DeepSeek: peak Mon-Fri 01:00-04:00 and 06:00-10:00 UTC, excluding Chinese public
 *    holidays; everything else (including all weekend and holidays) is 0.5x.
 *  - Z.ai GLM Coding Plan: peak Mon-Fri 06:00-10:00 UTC only; everything else is 0.5x credits.
 *  - OpenAI / xAI: the sync API has no time-of-day window — always 1.0x with a single
 *    concurrency cap. OpenAI's only discount is the async Batch API (0.5x, separate module).
 *
 * Providers are modelled by their PEAK windows: while one covers the minute (and the date
 * is not a public holiday) peak pricing applies, otherwise the off-peak multiplier does.
 * A provider with no peak windows never has a time-of-day discount.
 */

export type UrgencyLane = "urgent" | "standard" | "background";

export type ProviderId = "deepseek" | "zai-v3" | "openai" | "xai" | (string & {});

/** 0=Sun..6=Sat; omitted daysOfWeek = all days. Wrap-around supported when start > end. */
export interface UtcWindowSpec {
  daysOfWeek?: readonly number[];
  startMinuteOfDayUtc: number;
  endMinuteOfDayUtc: number;
  label: string;
}

export interface ProviderPricingProfile {
  provider: ProviderId;
  displayName: string;
  baseCostPerMillionInputUsd: number;
  baseCostPerMillionOutputUsd: number;
  /** PEAK windows (UTC): while one covers the minute and the date is not a holiday, the
   *  peak multiplier applies. Empty: the provider has no time-of-day pricing. */
  peakWindows: readonly UtcWindowSpec[];
  /** Price multiplier while at peak (1 for every shipped profile). */
  peakMultiplier: number;
  /** Price multiplier outside every peak window. 0.5 where an off-peak discount exists,
   *  1 for providers without one (never "off-peak" for scheduling purposes). */
  offPeakMultiplier: number;
  /** Report label of the off-peak state. */
  offPeakLabel: string;
  /** Public holidays (YYYY-MM-DD UTC dates) on which peak windows are suppressed: the whole
   *  day prices off-peak. Default: empty — the operator supplies the calendar (config
   *  `deepseekHolidays` or setProviderHolidays). */
  holidays?: readonly string[];
  peakConcurrency: number;
  offPeakConcurrency: number;
  fallbackProviders?: readonly ProviderId[];
}

export interface PricingWindowEvaluation {
  provider: ProviderId;
  atUtc: string;
  /** A real off-peak discount is active (multiplier strictly below the peak multiplier). */
  isOffPeak: boolean;
  /** A peak window covers the minute: price deferral is worth considering. */
  atPeak: boolean;
  multiplier: number;
  activeWindowLabel: string;
  nextOffPeakStartUtc: string | null;
  effectiveConcurrencyCap: number;
}

export interface SchedulableWorkItem {
  qitemId: string;
  title: string;
  lane: UrgencyLane;
  preferredProvider: ProviderId;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  allowFallbackOnPeak?: boolean;
}

export interface ScheduleDecision {
  qitemId: string;
  title: string;
  lane: UrgencyLane;
  preferredProvider: ProviderId;
  assignedProvider: ProviderId;
  action: "dispatch_now" | "defer" | "reroute_provider";
  reason: string;
  /** Invariant: non-null, valid ISO and strictly after the evaluation time whenever
   *  action is "defer" (assertScheduleDeferInvariant). Null otherwise. */
  deferUntil: string | null;
  peakBypass: boolean;
  multiplier: number;
  effectiveConcurrencyCap: number;
  baselineCostUsd: number;
  scheduledCostUsd: number;
  estimatedSavingsUsd: number;
}

export interface CostSavingsSummary {
  totalItems: number;
  dispatchedNow: number;
  rerouted: number;
  deferred: number;
  baselinePeakCostUsd: number;
  optimizedCostUsd: number;
  totalSavingsUsd: number;
  savingsPercent: number;
  effectiveTokenMultiplier: number;
}

export type DispatchGuardVerdict = { verdict: "allow" } | { verdict: "veto"; message: string; deferUntil: string | null };

/** Maps a queue row's facts to the urgency lane: an urgent/critical priority or a lane:urgent
 *  tag is urgent, a lane:background tag is background, anything else standard. */
export function resolveUrgencyLane(priority: string | null | undefined, tags: readonly (string | null)[]): UrgencyLane {
  if (priority === "urgent" || priority === "critical") return "urgent";
  if (tags.includes("lane:urgent")) return "urgent";
  if (tags.includes("lane:background")) return "background";
  return "standard";
}

const MINUTES_PER_DAY = 1440;
const SCAN_DAYS = 7;
const DEFAULT_RETRY_SECONDS = 60;

export const DEFAULT_PROVIDER_PROFILES: Record<string, ProviderPricingProfile> = {
  deepseek: {
    provider: "deepseek",
    displayName: "DeepSeek",
    baseCostPerMillionInputUsd: 0.28,
    baseCostPerMillionOutputUsd: 0.42,
    peakWindows: [
      // Weekday 01:00-04:00 UTC.
      { daysOfWeek: [1, 2, 3, 4, 5], startMinuteOfDayUtc: 60, endMinuteOfDayUtc: 240, label: "deepseek-peak-early" },
      // Weekday 06:00-10:00 UTC.
      { daysOfWeek: [1, 2, 3, 4, 5], startMinuteOfDayUtc: 360, endMinuteOfDayUtc: 600, label: "deepseek-peak-morning" },
    ],
    peakMultiplier: 1,
    offPeakMultiplier: 0.5,
    offPeakLabel: "deepseek-off-peak-half-price",
    peakConcurrency: 2,
    offPeakConcurrency: 8,
    fallbackProviders: ["zai-v3", "openai"],
  },
  "zai-v3": {
    provider: "zai-v3",
    displayName: "Z.ai GLM Coding Plan",
    baseCostPerMillionInputUsd: 0.2,
    baseCostPerMillionOutputUsd: 0.6,
    peakWindows: [
      // Weekday 06:00-10:00 UTC: the coding plan's only peak window.
      { daysOfWeek: [1, 2, 3, 4, 5], startMinuteOfDayUtc: 360, endMinuteOfDayUtc: 600, label: "zai-peak-morning" },
    ],
    peakMultiplier: 1,
    offPeakMultiplier: 0.5,
    offPeakLabel: "zai-off-peak-half-credit",
    peakConcurrency: 2,
    offPeakConcurrency: 6,
    fallbackProviders: ["deepseek"],
  },
  openai: {
    provider: "openai",
    displayName: "OpenAI",
    baseCostPerMillionInputUsd: 1.25,
    baseCostPerMillionOutputUsd: 5.0,
    // The sync API has no time-of-day off-peak window: one multiplier, one cap.
    peakWindows: [],
    peakMultiplier: 1,
    offPeakMultiplier: 1,
    offPeakLabel: "openai-sync-no-off-peak",
    peakConcurrency: 4,
    offPeakConcurrency: 4,
  },
  xai: {
    provider: "xai",
    displayName: "xAI",
    baseCostPerMillionInputUsd: 0.6,
    baseCostPerMillionOutputUsd: 2.4,
    peakWindows: [],
    peakMultiplier: 1,
    offPeakMultiplier: 1,
    offPeakLabel: "xai-sync-no-off-peak",
    peakConcurrency: 4,
    offPeakConcurrency: 4,
  },
};

/** Operator-supplied holiday calendars, keyed by provider; they override the profile's own list. */
const providerHolidayOverrides = new Map<string, ReadonlySet<string>>();

/** Sets the operator-supplied public-holiday calendar for a provider (YYYY-MM-DD UTC dates),
 *  overriding the profile's own list. An empty list clears the override. Default: none set. */
export function setProviderHolidays(provider: ProviderId, dates: readonly string[] | null | undefined): void {
  if (dates === null || dates === undefined || dates.length === 0) providerHolidayOverrides.delete(provider);
  else providerHolidayOverrides.set(provider, new Set(dates));
}

/** Clears every operator-supplied holiday override (tests and config reloads). */
export function clearProviderHolidays(): void {
  providerHolidayOverrides.clear();
}

function holidaysFor(profile: ProviderPricingProfile, perCall?: readonly string[]): ReadonlySet<string> {
  if (perCall !== undefined) return new Set(perCall);
  const override = providerHolidayOverrides.get(profile.provider);
  if (override !== undefined) return override;
  return new Set(profile.holidays ?? []);
}

function normalizeDate(atUtc: Date | string): Date {
  return atUtc instanceof Date ? atUtc : new Date(atUtc);
}

function dayAllowed(daysOfWeek: readonly number[] | undefined, day: number): boolean {
  return daysOfWeek === undefined || daysOfWeek.includes(day);
}

function minuteOfDayUtc(at: Date): number {
  return at.getUTCHours() * 60 + at.getUTCMinutes();
}

export function isMinuteInWindow(window: UtcWindowSpec, at: Date): boolean {
  const day = at.getUTCDay();
  const minute = minuteOfDayUtc(at);
  const { startMinuteOfDayUtc: start, endMinuteOfDayUtc: end } = window;
  if (start === end) return false;
  if (start < end) {
    return dayAllowed(window.daysOfWeek, day) && minute >= start && minute < end;
  }
  // Wrap-around window (e.g. 990..30). Minutes before `end` belong to the previous day,
  // so the previous calendar day must itself be an allowed day.
  if (minute >= start) return dayAllowed(window.daysOfWeek, day);
  if (minute < end) {
    const previousDay = (day + 6) % 7;
    return dayAllowed(window.daysOfWeek, previousDay);
  }
  return false;
}

function utcDateString(at: Date): string {
  return at.toISOString().slice(0, 10);
}

interface WindowState {
  multiplier: number;
  label: string;
  isOffPeak: boolean;
  atPeak: boolean;
}

function windowStateAt(profile: ProviderPricingProfile, at: Date, holidays: ReadonlySet<string>): WindowState {
  // A public holiday suppresses every peak window: the whole day prices off-peak.
  if (holidays.size > 0 && holidays.has(utcDateString(at))) {
    return { multiplier: profile.offPeakMultiplier, label: "public-holiday", isOffPeak: profile.offPeakMultiplier < profile.peakMultiplier, atPeak: false };
  }
  for (const window of profile.peakWindows) {
    if (!isMinuteInWindow(window, at)) continue;
    return { multiplier: profile.peakMultiplier, label: window.label, isOffPeak: false, atPeak: true };
  }
  return { multiplier: profile.offPeakMultiplier, label: profile.offPeakLabel, isOffPeak: profile.offPeakMultiplier < profile.peakMultiplier, atPeak: false };
}

function hasOffPeakDiscount(profile: ProviderPricingProfile): boolean {
  return profile.offPeakMultiplier < profile.peakMultiplier;
}

export function computeNextOffPeakStart(profile: ProviderPricingProfile, atUtc: Date | string, holidays?: readonly string[]): Date | null {
  if (!hasOffPeakDiscount(profile)) return null;
  const at = normalizeDate(atUtc);
  const calendar = holidaysFor(profile, holidays);
  const start = new Date(at.getTime());
  start.setUTCSeconds(0, 0);
  const totalMinutes = SCAN_DAYS * MINUTES_PER_DAY + 1;
  for (let offset = 0; offset <= totalMinutes; offset += 1) {
    const candidate = new Date(start.getTime() + offset * 60_000);
    if (windowStateAt(profile, candidate, calendar).isOffPeak) return candidate;
  }
  return null;
}

function resolveProfile(provider: ProviderId, customProfiles?: Record<string, ProviderPricingProfile>): ProviderPricingProfile {
  const profile = customProfiles?.[provider] ?? DEFAULT_PROVIDER_PROFILES[provider];
  if (!profile) throw new Error(`Unknown provider pricing profile: ${provider}`);
  return profile;
}

export function evaluatePricingWindow(
  provider: ProviderId,
  atUtc: Date | string,
  customProfiles?: Record<string, ProviderPricingProfile>,
  holidays?: readonly string[],
): PricingWindowEvaluation {
  const profile = resolveProfile(provider, customProfiles);
  const at = normalizeDate(atUtc);
  const state = windowStateAt(profile, at, holidaysFor(profile, holidays));
  const next = state.isOffPeak || !hasOffPeakDiscount(profile) ? null : computeNextOffPeakStart(profile, at, holidays);
  return {
    provider,
    atUtc: at.toISOString(),
    isOffPeak: state.isOffPeak,
    atPeak: state.atPeak,
    multiplier: state.multiplier,
    activeWindowLabel: state.label,
    nextOffPeakStartUtc: next === null ? null : next.toISOString(),
    effectiveConcurrencyCap: state.isOffPeak ? profile.offPeakConcurrency : profile.peakConcurrency,
  };
}

function baselineCostUsd(profile: ProviderPricingProfile, item: Pick<SchedulableWorkItem, "estimatedInputTokens" | "estimatedOutputTokens">): number {
  return (
    (item.estimatedInputTokens / 1_000_000) * profile.baseCostPerMillionInputUsd +
    (item.estimatedOutputTokens / 1_000_000) * profile.baseCostPerMillionOutputUsd
  );
}

export interface ScheduleWorkItemOptions {
  atUtc: Date | string;
  inFlightByProvider?: Record<string, number>;
  profiles?: Record<string, ProviderPricingProfile>;
  /** Holiday calendar (YYYY-MM-DD UTC dates) for this evaluation; overrides the profile's
   *  own list and any operator override. */
  holidays?: readonly string[];
  /** Concurrency-throttle retry interval: a throttled defer reschedules at now + retrySeconds. */
  retrySeconds?: number;
}

export function scheduleWorkItem(item: SchedulableWorkItem, options: ScheduleWorkItemOptions): ScheduleDecision {
  const at = normalizeDate(options.atUtc);
  const profile = resolveProfile(item.preferredProvider, options.profiles);
  const evaluation = evaluatePricingWindow(profile.provider, at, options.profiles, options.holidays);
  const inFlight = options.inFlightByProvider?.[profile.provider] ?? 0;
  const baseline = baselineCostUsd(profile, item);
  const retrySeconds = options.retrySeconds ?? DEFAULT_RETRY_SECONDS;

  const decision: ScheduleDecision = {
    qitemId: item.qitemId,
    title: item.title,
    lane: item.lane,
    preferredProvider: profile.provider,
    assignedProvider: profile.provider,
    action: "dispatch_now",
    reason: "",
    deferUntil: null,
    peakBypass: false,
    multiplier: evaluation.multiplier,
    effectiveConcurrencyCap: evaluation.effectiveConcurrencyCap,
    baselineCostUsd: baseline,
    scheduledCostUsd: baseline * evaluation.multiplier,
    estimatedSavingsUsd: baseline * (1 - evaluation.multiplier),
  };

  const throttled = (): ScheduleDecision => {
    // A concurrency throttle defers to a concrete retry time, never an open-ended wait.
    decision.action = "defer";
    decision.deferUntil = new Date(at.getTime() + retrySeconds * 1000).toISOString();
    decision.reason = `${profile.provider} concurrency cap reached (${inFlight}/${evaluation.effectiveConcurrencyCap} in flight); retry in ${retrySeconds}s`;
    return decision;
  };

  // Urgent work never waits on price: bypass peak entirely.
  if (item.lane === "urgent") {
    decision.peakBypass = evaluation.atPeak;
    decision.reason = evaluation.atPeak
      ? `urgent lane bypasses peak window "${evaluation.activeWindowLabel}" on ${profile.provider} (peakConcurrency=${profile.peakConcurrency})`
      : `urgent lane dispatched now (${evaluation.isOffPeak ? `off-peak "${evaluation.activeWindowLabel}" ${evaluation.multiplier}x` : "no price window"} on ${profile.provider})`;
    return decision;
  }

  if (evaluation.isOffPeak) {
    if (inFlight < evaluation.effectiveConcurrencyCap) {
      decision.reason = `off-peak window "${evaluation.activeWindowLabel}" active on ${profile.provider} (${evaluation.multiplier}x, cap ${evaluation.effectiveConcurrencyCap})`;
      return decision;
    }
    return throttled();
  }

  // Peak pricing (a peak window covers the minute). Off-peak fallback providers first.
  if (evaluation.atPeak && item.allowFallbackOnPeak === true) {
    for (const candidateId of profile.fallbackProviders ?? []) {
      const candidate = resolveProfile(candidateId, options.profiles);
      const candidateEvaluation = evaluatePricingWindow(candidate.provider, at, options.profiles, options.holidays);
      const candidateInFlight = options.inFlightByProvider?.[candidate.provider] ?? 0;
      if (!candidateEvaluation.isOffPeak) continue;
      if (candidateInFlight >= candidateEvaluation.effectiveConcurrencyCap) continue;
      const candidateBaseline = baselineCostUsd(candidate, item);
      decision.assignedProvider = candidate.provider;
      decision.action = "reroute_provider";
      decision.multiplier = candidateEvaluation.multiplier;
      decision.effectiveConcurrencyCap = candidateEvaluation.effectiveConcurrencyCap;
      decision.scheduledCostUsd = candidateBaseline * candidateEvaluation.multiplier;
      decision.estimatedSavingsUsd = candidateBaseline * (1 - candidateEvaluation.multiplier);
      decision.reason = `${profile.provider} is at peak (${evaluation.multiplier}x); rerouted to off-peak fallback ${candidate.provider} window "${candidateEvaluation.activeWindowLabel}" (${candidateEvaluation.multiplier}x)`;
      return decision;
    }
  }

  if (evaluation.atPeak) {
    // Defer to the next genuine off-peak window, but only when it actually saves: a provider
    // with no cheaper window is dispatched now at full price instead of being parked forever.
    const next = computeNextOffPeakStart(profile, at, options.holidays);
    if (next !== null) {
      const nextState = windowStateAt(profile, next, holidaysFor(profile, options.holidays));
      decision.action = "defer";
      decision.deferUntil = next.toISOString();
      decision.multiplier = nextState.multiplier;
      decision.scheduledCostUsd = baseline * nextState.multiplier;
      decision.estimatedSavingsUsd = baseline - decision.scheduledCostUsd;
      decision.reason = `${profile.provider} peak window "${evaluation.activeWindowLabel}" (${evaluation.multiplier}x); deferring until off-peak window "${nextState.label}" (${nextState.multiplier}x)`;
      return decision;
    }
  }

  // No off-peak window (or none that saves): dispatch now at 1.0x when capacity allows.
  if (inFlight < evaluation.effectiveConcurrencyCap) {
    decision.reason = `${profile.provider} has no off-peak sync window; dispatching now at ${evaluation.multiplier}x (cap ${evaluation.effectiveConcurrencyCap})`;
    return decision;
  }
  return throttled();
}

/** The defer invariant: every "defer" carries a non-null, valid ISO deferUntil strictly after
 *  the evaluation time. Throws with the violation; returns silently when it holds. */
export function assertScheduleDeferInvariant(decisions: readonly ScheduleDecision[], atUtc: Date | string): void {
  const at = normalizeDate(atUtc).getTime();
  for (const decision of decisions) {
    if (decision.action !== "defer") continue;
    if (decision.deferUntil === null) throw new Error(`defer decision for ${decision.qitemId} has null deferUntil`);
    const deferUntil = Date.parse(decision.deferUntil);
    if (Number.isNaN(deferUntil)) throw new Error(`defer decision for ${decision.qitemId} has invalid deferUntil "${decision.deferUntil}"`);
    if (deferUntil <= at) throw new Error(`defer decision for ${decision.qitemId} has deferUntil "${decision.deferUntil}" not after ${normalizeDate(atUtc).toISOString()}`);
  }
}

export interface ScheduleQueueOptions extends ScheduleWorkItemOptions {}

export function scheduleQueue(
  items: readonly SchedulableWorkItem[],
  options: ScheduleQueueOptions,
): { decisions: ScheduleDecision[]; summary: CostSavingsSummary } {
  const inFlight: Record<string, number> = { ...(options.inFlightByProvider ?? {}) };
  const decisions = items.map((item) => {
    const decision = scheduleWorkItem(item, { ...options, inFlightByProvider: inFlight });
    if (decision.action === "dispatch_now" || decision.action === "reroute_provider") {
      inFlight[decision.assignedProvider] = (inFlight[decision.assignedProvider] ?? 0) + 1;
    }
    return decision;
  });

  const summary = decisions.reduce(
    (acc, decision) => {
      acc.baselinePeakCostUsd += decision.baselineCostUsd;
      acc.optimizedCostUsd += decision.scheduledCostUsd;
      if (decision.action === "dispatch_now") acc.dispatchedNow += 1;
      else if (decision.action === "reroute_provider") acc.rerouted += 1;
      else acc.deferred += 1;
      return acc;
    },
    { dispatchedNow: 0, rerouted: 0, deferred: 0, baselinePeakCostUsd: 0, optimizedCostUsd: 0 },
  );

  const totalSavingsUsd = summary.baselinePeakCostUsd - summary.optimizedCostUsd;
  return {
    decisions,
    summary: {
      totalItems: decisions.length,
      dispatchedNow: summary.dispatchedNow,
      rerouted: summary.rerouted,
      deferred: summary.deferred,
      baselinePeakCostUsd: summary.baselinePeakCostUsd,
      optimizedCostUsd: summary.optimizedCostUsd,
      totalSavingsUsd,
      savingsPercent: summary.baselinePeakCostUsd > 0 ? (totalSavingsUsd / summary.baselinePeakCostUsd) * 100 : 0,
      effectiveTokenMultiplier: summary.optimizedCostUsd > 0 ? summary.baselinePeakCostUsd / summary.optimizedCostUsd : 1,
    },
  };
}

export interface OffPeakDispatchGuardOptions extends ScheduleWorkItemOptions {}

/** Compatible with OpenRig SeatPoolDispatchGuardVerdict consumers. */
export function evaluateOffPeakDispatchGuard(
  item: SchedulableWorkItem,
  options: OffPeakDispatchGuardOptions,
): DispatchGuardVerdict {
  const decision = scheduleWorkItem(item, options);
  if (decision.action !== "defer") return { verdict: "allow" };
  return {
    verdict: "veto",
    message: `qitem ${item.qitemId} ("${item.title}") vetoed: ${decision.reason}${decision.deferUntil === null ? "" : `; deferUntil=${decision.deferUntil}`}`,
    deferUntil: decision.deferUntil,
  };
}
