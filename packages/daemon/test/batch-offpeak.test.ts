// Off-peak scheduling and the async Batch API lane: verified Dec 2026 pricing windows (DeepSeek
// peaks Mon-Fri 01:00-04:00 and 06:00-10:00 UTC with a holiday calendar, Z.ai GLM Coding Plan
// peaks Mon-Fri 06:00-10:00 UTC only, OpenAI/xAI have no time-of-day window), the defer
// invariant (a defer always carries a future deferUntil; a provider without an off-peak window
// dispatches now — the qi-105 regression), the opt-in config parsing, the seat-pool guard
// wrapper and the cost-window-batch watchdog policy against the real queue (full migrations,
// in-memory SQLite) and the MockBatchServer. Native: NOT RUN.
import { writeFileSync, rmSync } from "node:fs";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import {
	DEFAULT_PROVIDER_PROFILES,
	assertScheduleDeferInvariant,
	clearProviderHolidays,
	evaluateOffPeakDispatchGuard,
	evaluatePricingWindow,
	scheduleQueue,
	scheduleWorkItem,
	setProviderHolidays,
	type ProviderPricingProfile,
	type SchedulableWorkItem,
	type ScheduleDecision,
} from "../src/domain/offpeak-scheduler.js";
import {
	BatchApiExecutor,
	FileBatchCheckpointStore,
	batchInFlightQitems,
	buildBatchJsonl,
	classifyBatchEligibility,
	groupBySharedPrefix,
	parseBatchOutputJsonl,
	type BatchCheckpoint,
	type BatchRequestItem,
} from "../src/domain/batch-api-executor.js";
import {
	COST_SCHEDULING_DISABLED,
	loadCostSchedulingConfig,
	type CostSchedulingConfig,
} from "../src/domain/cost-scheduling-config.js";
import {
	laneForRow,
	makeCostSchedulingPoolGuardRunner,
	priceDeferralCandidate,
} from "../src/domain/cost-scheduling-pool-guard.js";
import {
	armCostWindowBatch,
	makeCostWindowBatchPolicy,
	runCostWindowBatch,
} from "../src/domain/policies/cost-window-batch.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import type { SeatPoolDispatchGuardRunner } from "../src/domain/seat-pool-dispatch-guard.js";
import { MockBatchServer } from "./helpers/mock-batch-server.js";

// 2026-12-30 is a Wednesday; 2027-01-01 a Friday; 2027-01-02 a Saturday.
const WEDNESDAY = "2026-12-30";
const at = (day: string, time: string): string => `${day}T${time}Z`;

describe("off-peak window evaluation (verified Dec 2026 windows)", () => {
	it("treats Wednesday midday UTC as DeepSeek off-peak (peak is only 01:00-04:00 and 06:00-10:00)", () => {
		const evaluation = evaluatePricingWindow("deepseek", at(WEDNESDAY, "12:00:00"));
		expect(evaluation.isOffPeak).toBe(true);
		expect(evaluation.multiplier).toBe(0.5);
		expect(evaluation.activeWindowLabel).toBe("deepseek-off-peak-half-price");
		expect(evaluation.effectiveConcurrencyCap).toBe(DEFAULT_PROVIDER_PROFILES.deepseek?.offPeakConcurrency);
		expect(evaluation.nextOffPeakStartUtc).toBeNull();
	});

	it.each([
		["00:59:00", false],
		["01:00:00", true],
		["03:59:00", true],
		["04:00:00", false],
		["05:59:00", false],
		["06:00:00", true],
		["09:59:00", true],
		["10:00:00", false],
	])("DeepSeek boundary at Wednesday %s UTC is %s", (time, peak) => {
		const evaluation = evaluatePricingWindow("deepseek", at(WEDNESDAY, time));
		expect(evaluation.atPeak).toBe(peak);
		expect(evaluation.isOffPeak).toBe(!peak);
		expect(evaluation.multiplier).toBe(peak ? 1 : 0.5);
		expect(evaluation.activeWindowLabel).toBe(peak ? (time < "04" ? "deepseek-peak-early" : "deepseek-peak-morning") : "deepseek-off-peak-half-price");
	});

	it.each([
		["05:59:00", false],
		["06:00:00", true],
		["09:59:00", true],
		["10:00:00", false],
	])("Z.ai GLM Coding Plan boundary at Wednesday %s UTC is %s", (time, peak) => {
		const evaluation = evaluatePricingWindow("zai-v3", at(WEDNESDAY, time));
		expect(evaluation.atPeak).toBe(peak);
		expect(evaluation.isOffPeak).toBe(!peak);
		expect(evaluation.activeWindowLabel).toBe(peak ? "zai-peak-morning" : "zai-off-peak-half-credit");
	});

	it("marks the whole weekend off-peak for DeepSeek and Z.ai", () => {
		for (const day of ["2027-01-02", "2027-01-03"]) {
			for (const time of ["00:30:00", "07:30:00", "12:00:00", "23:00:00"]) {
				for (const provider of ["deepseek", "zai-v3"]) {
					const evaluation = evaluatePricingWindow(provider, at(day, time));
					expect(evaluation.atPeak, `${provider} ${day} ${time}`).toBe(false);
					expect(evaluation.isOffPeak, `${provider} ${day} ${time}`).toBe(true);
					expect(evaluation.multiplier).toBe(0.5);
				}
			}
		}
	});

	it("OpenAI and xAI are never off-peak: no window, 1x, a single cap", () => {
		for (const provider of ["openai", "xai"]) {
			const profile = DEFAULT_PROVIDER_PROFILES[provider]!;
			expect(profile.peakWindows).toHaveLength(0);
			expect(profile.offPeakMultiplier).toBe(1);
			expect(profile.peakConcurrency).toBe(profile.offPeakConcurrency);
			for (const time of ["02:30:00", "07:30:00", "12:00:00", "18:00:00"]) {
				const evaluation = evaluatePricingWindow(provider, at(WEDNESDAY, time));
				expect(evaluation.isOffPeak, `${provider} ${time}`).toBe(false);
				expect(evaluation.atPeak, `${provider} ${time}`).toBe(false);
				expect(evaluation.multiplier).toBe(1);
				expect(evaluation.nextOffPeakStartUtc).toBeNull();
			}
		}
	});

	it("nextOffPeakStartUtc from the morning peak is 10:00 UTC, from the early peak 04:00 UTC", () => {
		expect(evaluatePricingWindow("deepseek", at(WEDNESDAY, "07:30:00")).nextOffPeakStartUtc).toBe(`${WEDNESDAY}T10:00:00.000Z`);
		expect(evaluatePricingWindow("deepseek", at(WEDNESDAY, "02:30:00")).nextOffPeakStartUtc).toBe(`${WEDNESDAY}T04:00:00.000Z`);
		expect(evaluatePricingWindow("zai-v3", at(WEDNESDAY, "07:30:00")).nextOffPeakStartUtc).toBe(`${WEDNESDAY}T10:00:00.000Z`);
	});

	it("a Chinese public holiday turns a weekday peak into off-peak (profile, options and operator override)", () => {
		// Friday 2027-01-01, 07:30 UTC: peak without a calendar, off-peak with one.
		expect(evaluatePricingWindow("deepseek", at("2027-01-01", "07:30:00")).atPeak).toBe(true);
		expect(evaluatePricingWindow("deepseek", at("2027-01-01", "07:30:00"), undefined, ["2027-01-01"]))
			.toMatchObject({ isOffPeak: true, multiplier: 0.5, activeWindowLabel: "public-holiday", atPeak: false });
		// Holidays only suppress peak windows; the day before is untouched.
		expect(evaluatePricingWindow("deepseek", at("2026-12-31", "07:30:00"), undefined, ["2027-01-01"]).atPeak).toBe(true);

		const profiles: Record<string, ProviderPricingProfile> = {
			deepseek: { ...DEFAULT_PROVIDER_PROFILES.deepseek!, holidays: ["2027-01-01"] },
		};
		expect(evaluatePricingWindow("deepseek", at("2027-01-01", "07:30:00"), profiles).isOffPeak).toBe(true);

		setProviderHolidays("deepseek", ["2027-01-01"]);
		try {
			expect(evaluatePricingWindow("deepseek", at("2027-01-01", "07:30:00")).isOffPeak).toBe(true);
			// Per-call holidays take precedence over the operator override.
			expect(evaluatePricingWindow("deepseek", at("2027-01-01", "07:30:00"), undefined, []).atPeak).toBe(true);
		} finally {
			clearProviderHolidays();
		}
		expect(evaluatePricingWindow("deepseek", at("2027-01-01", "07:30:00")).atPeak).toBe(true);
	});

	it("supports custom provider peak windows, including wrap-around", () => {
		const profiles: Record<string, ProviderPricingProfile> = {
			"acme-cheap": {
				provider: "acme-cheap",
				displayName: "Acme Cheap",
				baseCostPerMillionInputUsd: 0.1,
				baseCostPerMillionOutputUsd: 0.3,
				peakWindows: [{ daysOfWeek: [3], startMinuteOfDayUtc: 0, endMinuteOfDayUtc: 360, label: "acme-dawn-peak" }],
				peakMultiplier: 1,
				offPeakMultiplier: 0.25,
				offPeakLabel: "acme-off-peak",
				peakConcurrency: 1,
				offPeakConcurrency: 4,
			},
		};
		expect(evaluatePricingWindow("acme-cheap", at(WEDNESDAY, "05:00:00"), profiles)).toMatchObject({ isOffPeak: false, atPeak: true, multiplier: 1 });
		expect(evaluatePricingWindow("acme-cheap", at(WEDNESDAY, "07:00:00"), profiles)).toMatchObject({ isOffPeak: true, multiplier: 0.25 });
		expect(evaluatePricingWindow("acme-cheap", at("2026-12-31", "05:00:00"), profiles).atPeak).toBe(false);
	});
});

describe("deferUntil and the qi-105 regression", () => {
	it("defers from the Wednesday morning peak to the exact 10:00 UTC window start", () => {
		const decision = scheduleWorkItem(
			{
				qitemId: "q-defer",
				title: "audit",
				lane: "standard",
				preferredProvider: "deepseek",
				estimatedInputTokens: 100_000,
				estimatedOutputTokens: 10_000,
			},
			{ atUtc: at(WEDNESDAY, "07:30:00") },
		);
		expect(decision.action).toBe("defer");
		expect(decision.deferUntil).toBe(`${WEDNESDAY}T10:00:00.000Z`);
		expect(decision.scheduledCostUsd).toBeCloseTo(decision.baselineCostUsd * 0.5, 10);
		expect(decision.estimatedSavingsUsd).toBeCloseTo(decision.baselineCostUsd * 0.5, 10);
	});

	it("qi-105: a standard OpenAI job dispatches now at 1x — never deferred without a deferUntil", () => {
		for (const atUtc of [at(WEDNESDAY, "07:30:00"), at(WEDNESDAY, "02:30:00"), at(WEDNESDAY, "18:00:00"), at("2027-01-02", "12:00:00")]) {
			const decision = scheduleWorkItem(
				{ qitemId: "qi-105", title: "PR review wave #48", lane: "standard", preferredProvider: "openai", estimatedInputTokens: 900_000, estimatedOutputTokens: 180_000 },
				{ atUtc },
			);
			expect(decision.action, atUtc).toBe("dispatch_now");
			expect(decision.deferUntil).toBeNull();
			expect(decision.multiplier).toBe(1);
			expect(decision.estimatedSavingsUsd).toBe(0);
			expect(decision.reason).toContain("no off-peak sync window");
		}
	});

	it("a concurrency throttle on a no-window provider defers to a concrete retry time, not null", () => {
		const decision = scheduleWorkItem(
			{ qitemId: "q-openai", title: "summarize", lane: "background", preferredProvider: "openai", estimatedInputTokens: 1000, estimatedOutputTokens: 100 },
			{ atUtc: at(WEDNESDAY, "12:00:00"), inFlightByProvider: { openai: 4 }, retrySeconds: 90 },
		);
		expect(decision.action).toBe("defer");
		expect(decision.deferUntil).toBe(`${WEDNESDAY}T12:01:30.000Z`);
		expect(decision.reason).toContain("retry in 90s");
	});

	it("the defer invariant holds across a whole week, every provider, lane and throttle state", () => {
		const providers = ["deepseek", "zai-v3", "openai", "xai"] as const;
		const items: SchedulableWorkItem[] = [];
		for (const provider of providers) {
			for (const lane of ["urgent", "standard", "background"] as const) {
				items.push({
					qitemId: `q-${provider}-${lane}`,
					title: "work",
					lane,
					preferredProvider: provider,
					estimatedInputTokens: 10_000,
					estimatedOutputTokens: 1_000,
					allowFallbackOnPeak: true,
				});
			}
		}
		for (let hour = 0; hour < 24 * 7; hour += 1) {
			const atUtc = new Date(Date.parse(`${WEDNESDAY}T00:00:00Z`) + hour * 3_600_000);
			const { decisions } = scheduleQueue(items, { atUtc, inFlightByProvider: { openai: 4, deepseek: 1 }, retrySeconds: 60 });
			expect(() => assertScheduleDeferInvariant(decisions, atUtc)).not.toThrow();
			for (const decision of decisions) {
				if (decision.action !== "defer") continue;
				expect(decision.deferUntil).not.toBeNull();
				expect(Date.parse(decision.deferUntil!)).toBeGreaterThan(atUtc.getTime());
			}
		}
		// A saturated provider still never defers without a timestamp.
		const saturated = scheduleQueue(items, { atUtc: at(WEDNESDAY, "12:00:00"), inFlightByProvider: { deepseek: 8, "zai-v3": 6, openai: 4, xai: 4 } });
		expect(() => assertScheduleDeferInvariant(saturated.decisions, at(WEDNESDAY, "12:00:00"))).not.toThrow();
	});
});

describe("urgency lanes", () => {
	const peakItem = {
		qitemId: "q-1",
		title: "work",
		preferredProvider: "deepseek",
		estimatedInputTokens: 200_000,
		estimatedOutputTokens: 20_000,
	} as const;

	it("urgent dispatches now during the morning peak with peakBypass", () => {
		const decision = scheduleWorkItem({ ...peakItem, lane: "urgent" }, { atUtc: at(WEDNESDAY, "07:30:00") });
		expect(decision.action).toBe("dispatch_now");
		expect(decision.peakBypass).toBe(true);
		expect(decision.assignedProvider).toBe("deepseek");
	});

	it("standard and background defer during the morning peak", () => {
		for (const lane of ["standard", "background"] as const) {
			const decision = scheduleWorkItem({ ...peakItem, lane }, { atUtc: at(WEDNESDAY, "07:30:00") });
			expect(decision.action).toBe("defer");
			expect(decision.peakBypass).toBe(false);
			expect(decision.deferUntil).toBe(`${WEDNESDAY}T10:00:00.000Z`);
		}
	});

	it("reroutes to an off-peak fallback at 02:30 UTC (DeepSeek early peak, Z.ai off-peak)", () => {
		const decision = scheduleWorkItem(
			{ ...peakItem, lane: "standard", allowFallbackOnPeak: true },
			{ atUtc: at(WEDNESDAY, "02:30:00") },
		);
		expect(decision.action).toBe("reroute_provider");
		expect(decision.assignedProvider).toBe("zai-v3");
		expect(decision.multiplier).toBe(0.5);
		expect(decision.scheduledCostUsd).toBeLessThan(decision.baselineCostUsd);
	});

	it("stays on the preferred provider when fallbacks are also at peak (07:30 UTC)", () => {
		const decision = scheduleWorkItem(
			{ ...peakItem, lane: "standard", allowFallbackOnPeak: true },
			{ atUtc: at(WEDNESDAY, "07:30:00") },
		);
		expect(decision.action).toBe("defer");
	});
});

describe("dynamic concurrency scaling", () => {
	it("uses peakConcurrency at peak and offPeakConcurrency off-peak", () => {
		const peak = scheduleWorkItem(
			{ qitemId: "q-c1", title: "w", lane: "background", preferredProvider: "deepseek", estimatedInputTokens: 1, estimatedOutputTokens: 1 },
			{ atUtc: at(WEDNESDAY, "07:30:00"), inFlightByProvider: { deepseek: 2 } },
		);
		expect(peak.effectiveConcurrencyCap).toBe(DEFAULT_PROVIDER_PROFILES.deepseek?.peakConcurrency);
		expect(peak.action).toBe("defer");
		expect(peak.deferUntil).toBe(`${WEDNESDAY}T10:00:00.000Z`);

		const offPeak = scheduleWorkItem(
			{ qitemId: "q-c2", title: "w", lane: "background", preferredProvider: "deepseek", estimatedInputTokens: 1, estimatedOutputTokens: 1 },
			{ atUtc: at(WEDNESDAY, "18:00:00"), inFlightByProvider: { deepseek: 4 } },
		);
		expect(offPeak.effectiveConcurrencyCap).toBe(DEFAULT_PROVIDER_PROFILES.deepseek?.offPeakConcurrency);
		expect(offPeak.action).toBe("dispatch_now");
	});

	it("defers even off-peak when the off-peak cap is saturated, with a retry timestamp", () => {
		const decision = scheduleWorkItem(
			{ qitemId: "q-c3", title: "w", lane: "background", preferredProvider: "deepseek", estimatedInputTokens: 1, estimatedOutputTokens: 1 },
			{ atUtc: at(WEDNESDAY, "18:00:00"), inFlightByProvider: { deepseek: 8 } },
		);
		expect(decision.action).toBe("defer");
		expect(decision.reason).toContain("concurrency");
		expect(decision.deferUntil).toBe(`${WEDNESDAY}T18:01:00.000Z`);
	});

	it("scheduleQueue tracks in-flight slots dynamically across dispatches", () => {
		const items = [0, 1, 2].map((index) => ({
			qitemId: `q-q${index}`,
			title: `work-${index}`,
			lane: "background" as const,
			preferredProvider: "deepseek" as const,
			estimatedInputTokens: 10_000,
			estimatedOutputTokens: 1_000,
		}));
		const { decisions } = scheduleQueue(items, { atUtc: at(WEDNESDAY, "07:30:00") });
		expect(decisions).toHaveLength(3);
		expect(decisions.every((decision) => decision.action === "defer")).toBe(true);
	});
});

describe("dispatch guard", () => {
	const guardItem = {
		qitemId: "q-guard",
		title: "nightly audit",
		lane: "background" as const,
		preferredProvider: "deepseek" as const,
		estimatedInputTokens: 50_000,
		estimatedOutputTokens: 5_000,
	};

	it("vetoes dispatch during the morning peak with a deferUntil hint", () => {
		const verdict = evaluateOffPeakDispatchGuard(guardItem, { atUtc: at(WEDNESDAY, "07:30:00") });
		expect(verdict.verdict).toBe("veto");
		if (verdict.verdict === "veto") {
			expect(verdict.message).toContain("q-guard");
			expect(verdict.deferUntil).toBe(`${WEDNESDAY}T10:00:00.000Z`);
			expect(verdict.message).toContain("deferUntil=");
		}
	});

	it("allows dispatch during off-peak", () => {
		const verdict = evaluateOffPeakDispatchGuard(guardItem, { atUtc: at(WEDNESDAY, "18:00:00") });
		expect(verdict).toEqual({ verdict: "allow" });
	});

	it("allows urgent work even during peak, and a no-window provider is never vetoed for price", () => {
		expect(evaluateOffPeakDispatchGuard({ ...guardItem, lane: "urgent" }, { atUtc: at(WEDNESDAY, "07:30:00") }))
			.toEqual({ verdict: "allow" });
		expect(evaluateOffPeakDispatchGuard({ ...guardItem, preferredProvider: "openai" }, { atUtc: at(WEDNESDAY, "07:30:00") }))
			.toEqual({ verdict: "allow" });
	});
});

describe("batch eligibility classifier", () => {
	const base = { qitemId: "q", title: "t", lane: "standard" as const };

	it("marks async-friendly kinds eligible", () => {
		for (const kind of ["pr_review", "triage", "security_audit", "codebase_audit", "doc_check", "summary"] as const) {
			const result = classifyBatchEligibility({ ...base, kind });
			expect(result.eligible, kind).toBe(true);
			expect(result.executionMode).toBe("async_batch");
		}
	});

	it("marks interactive/multi-turn/urgent work ineligible", () => {
		for (const kind of ["interactive_coding", "multi_turn_debug", "incident_hotfix"] as const) {
			const result = classifyBatchEligibility({ ...base, kind });
			expect(result.eligible, kind).toBe(false);
			expect(result.executionMode).toBe("sync_seat");
		}
		expect(classifyBatchEligibility({ ...base, kind: "pr_review", lane: "urgent" }).eligible).toBe(false);
		expect(classifyBatchEligibility({ ...base, kind: "pr_review", turns: 3 }).eligible).toBe(false);
		expect(classifyBatchEligibility({ ...base, kind: "pr_review", requiresInteractiveTools: true }).eligible).toBe(false);
	});
});

describe("prefix grouping", () => {
	const sharedSystem = "You are an OpenRig PR reviewer.";
	const requests: BatchRequestItem[] = [
		{ qitemId: "q-1", customId: "c-1", repo: "alpha", model: "m", systemPrompt: sharedSystem, userPrompt: "u1" },
		{ qitemId: "q-2", customId: "c-2", repo: "beta", model: "m", systemPrompt: "Different prompt", userPrompt: "u2" },
		{ qitemId: "q-3", customId: "c-3", repo: "alpha", model: "m", systemPrompt: sharedSystem, userPrompt: "u3" },
	];

	it("groups non-adjacent items with identical repo+systemPrompt into one contiguous prefix group", () => {
		const { orderedRequests, groups } = groupBySharedPrefix(requests);
		expect(groups).toHaveLength(2);
		expect(groups[0]?.repo).toBe("alpha");
		expect(groups[0]?.itemCount).toBe(2);
		expect(groups[0]?.customIds).toEqual(["c-1", "c-3"]);
		expect(groups[0]?.estimatedCacheHitRate).toBeCloseTo(0.5, 5);
		expect(groups[1]?.repo).toBe("beta");
		expect(groups[1]?.itemCount).toBe(1);
		expect(orderedRequests.map((r) => r.customId)).toEqual(["c-1", "c-3", "c-2"]);
	});

	it("accumulates higher cache hit rate as group size grows", () => {
		const { groups } = groupBySharedPrefix([
			requests[0]!,
			{ ...requests[1]!, repo: "alpha", systemPrompt: sharedSystem },
			requests[2]!,
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.itemCount).toBe(3);
		expect(groups[0]?.estimatedCacheHitRate).toBeCloseTo(2 / 3, 5);
	});
});

describe("JSONL build & parse round-trip", () => {
	const requests: BatchRequestItem[] = [
		{ qitemId: "q-1", customId: "req-a", repo: "alpha", model: "mock-model", systemPrompt: "sys", userPrompt: "hello", temperature: 0.2, maxTokens: 512 },
		{ qitemId: "q-2", customId: "req-b", repo: "alpha", model: "mock-model", systemPrompt: "sys", userPrompt: "FAIL_MARKER please fail" },
	];
	const mapping = { "req-a": "q-1", "req-b": "q-2" };

	it("builds valid OpenAI batch JSONL", () => {
		const jsonl = buildBatchJsonl(requests, "/v1/chat/completions");
		const lines = jsonl.trim().split("\n");
		expect(lines).toHaveLength(2);
		const first = JSON.parse(lines[0]!) as { custom_id: string; method: string; url: string; body: { model: string; max_tokens?: number } };
		expect(first).toMatchObject({ custom_id: "req-a", method: "POST", url: "/v1/chat/completions" });
		expect(first.body.model).toBe("mock-model");
		expect(first.body.max_tokens).toBe(512);
	});

	it("parses successes and failures back into BatchJobItemResult", () => {
		const output = [
			JSON.stringify({
				id: "resp-1",
				custom_id: "req-a",
				response: { status_code: 200, request_id: "r1", body: { choices: [{ message: { role: "assistant", content: "all good" } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } } },
			}),
			JSON.stringify({
				id: "resp-2",
				custom_id: "req-b",
				response: { status_code: 500, request_id: "r2", body: { error: { message: "upstream exploded" } } },
				error: "upstream exploded",
			}),
			"",
		].join("\n");
		const results = parseBatchOutputJsonl(output, mapping);
		expect(results).toHaveLength(2);
		expect(results[0]).toMatchObject({ qitemId: "q-1", status: "succeeded", content: "all good", promptTokens: 100, totalTokens: 140, error: null, batchDiscountApplied: true });
		expect(results[1]).toMatchObject({ qitemId: "q-2", status: "failed", content: null, error: "upstream exploded" });
	});
});

describe("in-flight batch coverage", () => {
	it("only uploaded/submitted checkpoints younger than 24h own their rows", () => {
		const fresh = new Date().toISOString();
		const stale = new Date(Date.now() - 25 * 3_600_000).toISOString();
		const checkpoints: BatchCheckpoint[] = [
			{ checkpointId: "cw-live", phase: "submitted", updatedAt: fresh, endpoint: "/v1/chat/completions", customIdToQitemId: { a: "q-1", b: "q-2" } },
			{ checkpointId: "cw-stale", phase: "submitted", updatedAt: stale, endpoint: "/v1/chat/completions", customIdToQitemId: { a: "q-3" } },
			{ checkpointId: "cw-done", phase: "completed", updatedAt: fresh, endpoint: "/v1/chat/completions", customIdToQitemId: { a: "q-4" } },
		];
		const inFlight = batchInFlightQitems(checkpoints, new Date());
		expect([...inFlight.keys()]).toEqual(["q-1", "q-2"]);
		expect(inFlight.get("q-1")?.checkpointId).toBe("cw-live");
	});
});

describe("full HTTP lifecycle against MockBatchServer", () => {
	let server: MockBatchServer;

	beforeEach(async () => {
		server = new MockBatchServer({ pollsBeforeComplete: 2 });
	});

	afterEach(async () => {
		await server.close();
	});

	it("runs upload -> create -> poll -> download -> parse end to end", async () => {
		const { baseUrl } = await server.start();
		const executor = new BatchApiExecutor({ baseUrl, apiKey: "test-key", pollIntervalMs: 10, maxPollAttempts: 50 });
		const requests: BatchRequestItem[] = [
			{ qitemId: "q-1", customId: "req-1", repo: "alpha", model: "mock-model", systemPrompt: "Review the repo.", userPrompt: "Review PR #1" },
			{ qitemId: "q-2", customId: "req-2", repo: "alpha", model: "mock-model", systemPrompt: "Review the repo.", userPrompt: "Review PR #2" },
			{ qitemId: "q-3", customId: "req-3", repo: "beta", model: "mock-model", systemPrompt: "Triage this.", userPrompt: "FAIL_MARKER" },
		];
		const { checkpoint, results, polls, prefixGroups } = await executor.executeBatch(requests);
		expect(checkpoint.phase).toBe("completed");
		expect(polls).toBeGreaterThanOrEqual(4);
		expect(results).toHaveLength(3);
		expect(results.filter((result) => result.status === "succeeded")).toHaveLength(2);
		expect(results.find((result) => result.customId === "req-3")?.status).toBe("failed");
		expect(results.every((result) => result.batchDiscountApplied)).toBe(true);
		expect(prefixGroups.length).toBeGreaterThanOrEqual(2);
		expect(checkpoint.customIdToQitemId["req-2"]).toBe("q-2");
		expect(server.stats.filesUploaded).toBe(1);
		expect(server.stats.batchesCreated).toBe(1);
		expect(server.stats.statusPolls).toBe(polls);
		expect(server.stats.filesDownloaded).toBe(1);
	}, 30_000);

	it("supports checkpoint stop-after-submitted then resume on a fresh executor without re-upload", async () => {
		const { baseUrl } = await server.start();
		const checkpointDir = await mkdtemp(join(tmpdir(), "openrig-batch-checkpoint-"));
		const store = new FileBatchCheckpointStore(checkpointDir);
		const firstExecutor = new BatchApiExecutor({ baseUrl, apiKey: "test-key", pollIntervalMs: 10, maxPollAttempts: 50, checkpointStore: store });
		const requests: BatchRequestItem[] = [
			{ qitemId: "q-a", customId: "req-a", repo: "alpha", model: "mock-model", systemPrompt: "Sys prompt A.", userPrompt: "task a" },
			{ qitemId: "q-b", customId: "req-b", repo: "alpha", model: "mock-model", systemPrompt: "Sys prompt A.", userPrompt: "task b" },
		];
		const staged = await firstExecutor.executeBatch(requests, { checkpointId: "resume-proof", stopAfterPhase: "submitted" });
		expect(staged.checkpoint.phase).toBe("submitted");
		expect(staged.results).toHaveLength(0);

		const secondExecutor = new BatchApiExecutor({ baseUrl, apiKey: "test-key", pollIntervalMs: 10, maxPollAttempts: 50, checkpointStore: store });
		const resumed = await secondExecutor.resumeBatch("resume-proof");
		expect(resumed.checkpoint.phase).toBe("completed");
		expect(resumed.results).toHaveLength(2);
		expect(resumed.results.every((result) => result.status === "succeeded")).toBe(true);
		expect(resumed.polls).toBeGreaterThanOrEqual(4);

		// Server-level proof: exactly one upload and one batch creation across both executors.
		expect(server.stats.filesUploaded).toBe(1);
		expect(server.stats.batchesCreated).toBe(1);
	}, 30_000);
});

describe("cost-scheduling config parsing", () => {
	const WEDNESDAY_PEAK = new Date(at(WEDNESDAY, "07:30:00"));
	const baseEnv = { OPENRIG_COST_SCHEDULING: undefined } as Record<string, string | undefined>;

	it("is disabled by default: no env, no file", () => {
		expect(loadCostSchedulingConfig({ env: {}, home: "/nonexistent" })).toEqual(COST_SCHEDULING_DISABLED);
	});

	it("opts in via env 1/true, and an explicit 0/false wins over an enabled file", async () => {
		const home = await mkdtemp(join(tmpdir(), "cost-cfg-"));
		try {
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify({ enabled: true, defaultProvider: "deepseek" }));
			expect(loadCostSchedulingConfig({ env: baseEnv, home })).toMatchObject({ enabled: true, defaultProvider: "deepseek" });
			expect(loadCostSchedulingConfig({ env: { OPENRIG_COST_SCHEDULING: "true" }, home: "/nonexistent" }).enabled).toBe(true);
			expect(loadCostSchedulingConfig({ env: { OPENRIG_COST_SCHEDULING: "1" }, home: "/nonexistent" }).enabled).toBe(true);
			expect(loadCostSchedulingConfig({ env: { OPENRIG_COST_SCHEDULING: "0" }, home }).enabled).toBe(false);
			expect(loadCostSchedulingConfig({ env: { OPENRIG_COST_SCHEDULING: "false" }, home }).enabled).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("parses the full file shape: defaultProvider, deepseekHolidays, retrySeconds, batch", async () => {
		const home = await mkdtemp(join(tmpdir(), "cost-cfg-"));
		try {
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify({
				enabled: true,
				defaultProvider: "deepseek",
				deepseekHolidays: ["2027-01-01"],
				retrySeconds: 120,
				batch: { enabled: true, baseUrl: "https://api.example.com", apiKeyEnv: "OPENAI_API_KEY", model: "gpt-4.1", systemPrompt: "You review." },
			}));
			const config = loadCostSchedulingConfig({ env: baseEnv, home });
			expect(config).toMatchObject({
				enabled: true,
				defaultProvider: "deepseek",
				deepseekHolidays: ["2027-01-01"],
				retrySeconds: 120,
				batch: { enabled: true, baseUrl: "https://api.example.com", apiKeyEnv: "OPENAI_API_KEY", model: "gpt-4.1", systemPrompt: "You review." },
			});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("an invalid file disables the feature with a warning and never crashes", async () => {
		const home = await mkdtemp(join(tmpdir(), "cost-cfg-"));
		const warnings: string[] = [];
		const load = () => loadCostSchedulingConfig({ env: baseEnv, home, warn: (m) => warnings.push(m) });
		try {
			writeFileSync(join(home, "cost-scheduling.json"), "{not json");
			expect(load()).toEqual(COST_SCHEDULING_DISABLED);
			expect(warnings.length).toBeGreaterThan(0);

			warnings.length = 0;
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify([1, 2]));
			expect(load()).toEqual(COST_SCHEDULING_DISABLED);
			expect(warnings.join(" ")).toContain("not a JSON object");

			warnings.length = 0;
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify({ enabled: "yes" }));
			expect(load()).toEqual(COST_SCHEDULING_DISABLED);

			warnings.length = 0;
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify({ enabled: true, retrySeconds: -5 }));
			expect(load()).toEqual(COST_SCHEDULING_DISABLED);

			// Env opt-in with a broken file still stays off: the file is unreadable, not absent.
			writeFileSync(join(home, "cost-scheduling.json"), "{oops");
			expect(loadCostSchedulingConfig({ env: { OPENRIG_COST_SCHEDULING: "1" }, home, warn: (m) => warnings.push(m) }).enabled).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("an invalid batch object drops only the batch lane; holidays are validated per entry", async () => {
		const home = await mkdtemp(join(tmpdir(), "cost-cfg-"));
		const warnings: string[] = [];
		try {
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify({
				enabled: true,
				defaultProvider: "deepseek",
				deepseekHolidays: ["2027-01-01", "not-a-date"],
				batch: { enabled: true, baseUrl: "", apiKeyEnv: "KEY", model: "m" },
			}));
			const config = loadCostSchedulingConfig({ env: baseEnv, home, warn: (m) => warnings.push(m) });
			expect(config.enabled).toBe(true);
			expect(config.defaultProvider).toBe("deepseek");
			expect(config.deepseekHolidays).toEqual(["2027-01-01"]);
			expect(config.batch).toBeNull();
			expect(warnings.join(" ")).toContain("batch");
			expect(warnings.join(" ")).toContain("not-a-date");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("never reads or warns API key values: only the env var name passes through", async () => {
		const home = await mkdtemp(join(tmpdir(), "cost-cfg-"));
		const warnings: string[] = [];
		try {
			writeFileSync(join(home, "cost-scheduling.json"), JSON.stringify({
				enabled: true,
				batch: { enabled: true, baseUrl: "https://api.example.com", apiKeyEnv: "not a valid name!", model: "m" },
			}));
			const config = loadCostSchedulingConfig({ env: baseEnv, home, warn: (m) => warnings.push(m) });
			expect(config.batch).toBeNull();
			expect(JSON.stringify(config)).not.toContain("sk-");
			expect(warnings.join(" ")).not.toContain("sk-");
			expect(warnings.join(" ")).toContain("apiKeyEnv");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("feeds the DeepSeek holiday calendar through the operator override", () => {
		// The wiring the daemon does: config.deepseekHolidays -> setProviderHolidays.
		setProviderHolidays("deepseek", ["2027-01-01"]);
		try {
			const evaluation = evaluatePricingWindow("deepseek", WEDNESDAY_PEAK);
			expect(evaluation.atPeak).toBe(true);
			const holiday = evaluatePricingWindow("deepseek", new Date("2027-01-01T07:30:00Z"));
			expect(holiday.isOffPeak).toBe(true);
			expect(holiday.activeWindowLabel).toBe("public-holiday");
		} finally {
			clearProviderHolidays();
		}
	});
});

describe("seat-pool dispatch guard wrapper", () => {
	let db: Database.Database;
	let repo: QueueRepository;
	const seenInputs: string[] = [];
	const base: SeatPoolDispatchGuardRunner = async (input) => {
		seenInputs.push(input.qitemId);
		return { verdict: "allow" };
	};
	const guardInput = (qitemId: string) => ({ argv: ["/usr/local/bin/external-guard"], qitemId, from: "dev-impl@pool-rig", to: "dev-impl-s1@pool-rig" });
	const enabledConfig = (overrides: Partial<CostSchedulingConfig> = {}): CostSchedulingConfig => ({
		enabled: true,
		defaultProvider: "deepseek",
		deepseekHolidays: [],
		batch: null,
		retrySeconds: 60,
		...overrides,
	});

	beforeEach(() => {
		db = createAllMigrationsTestDb();
		repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: (() => ({ ok: true, entities: [] })) as never });
		seenInputs.length = 0;
	});
	afterEach(() => {
		db.close();
		clearProviderHolidays();
	});

	const createRow = async (options: { priority?: "routine" | "urgent" | "critical"; tags?: string[] } = {}) =>
		(await repo.create({
			sourceSession: "orch@rig-a",
			destinationSession: "dev-impl@rig-a",
			body: "nightly audit work",
			summary: "nightly audit",
			...(options.priority !== undefined ? { priority: options.priority } : {}),
			...(options.tags !== undefined ? { tags: options.tags } : {}),
			nudge: false,
		})).qitemId;

	it("maps a row's facts to a lane, and only background or provider-tagged standard rows are price-deferral candidates", () => {
		expect(laneForRow("urgent", [])).toBe("urgent");
		expect(laneForRow("critical", [])).toBe("urgent");
		expect(laneForRow("routine", ["lane:urgent"])).toBe("urgent");
		expect(laneForRow("routine", ["lane:background"])).toBe("background");
		expect(laneForRow("routine", ["lane:standard"])).toBe("standard");
		expect(laneForRow("routine", [])).toBe("standard");
		const item = (tags: string[]) => ({ lane: laneForRow("routine", tags) });
		expect(priceDeferralCandidate(item(["lane:background", "provider:deepseek"]), { tags: ["lane:background", "provider:deepseek"] })).toBe(true);
		expect(priceDeferralCandidate(item(["lane:standard", "provider:deepseek"]), { tags: ["lane:standard", "provider:deepseek"] })).toBe(true);
		expect(priceDeferralCandidate(item(["lane:standard"]), { tags: ["lane:standard"] })).toBe(false);
		expect(priceDeferralCandidate(item([]), { tags: [] })).toBe(false);
	});

	it("when disabled, the wrapper is exactly the base runner's behaviour", async () => {
		const row = await createRow({ tags: ["lane:background"] });
		const runner = makeCostSchedulingPoolGuardRunner({ config: COST_SCHEDULING_DISABLED, queueRepo: repo, base });
		expect(await runner(guardInput(row))).toEqual({ verdict: "allow" });
		expect(seenInputs).toEqual([row]);
	});

	it("a background row at the DeepSeek morning peak is vetoed with the deferUntil in the message", async () => {
		const row = await createRow({ tags: ["lane:background"] });
		const runner = makeCostSchedulingPoolGuardRunner({
			config: enabledConfig(),
			queueRepo: repo,
			base,
			now: () => new Date(at(WEDNESDAY, "07:30:00")),
		});
		const verdict = await runner(guardInput(row));
		expect(verdict).toMatchObject({ verdict: "veto" });
		if (verdict.verdict === "veto") {
			expect(verdict.message).toContain(row);
			expect(verdict.message).toContain(`deferUntil=${WEDNESDAY}T10:00:00.000Z`);
		}
		expect(seenInputs).toEqual([]);
	});

	it("the same row is allowed once off-peak, and a provider tag without a window is never vetoed", async () => {
		const background = await createRow({ tags: ["lane:background"] });
		const openaiBackground = await createRow({ tags: ["lane:background", "provider:openai"] });
		const runner = makeCostSchedulingPoolGuardRunner({
			config: enabledConfig(),
			queueRepo: repo,
			base,
			now: () => new Date(at(WEDNESDAY, "18:00:00")),
		});
		expect(await runner(guardInput(background))).toEqual({ verdict: "allow" });
		expect(await runner(guardInput(openaiBackground))).toEqual({ verdict: "allow" });
		expect(seenInputs).toEqual([background, openaiBackground]);

		// A standard row with a provider tag defers at peak; without one it never does.
		const standardTagged = await createRow({ tags: ["lane:standard", "provider:deepseek"] });
		const standardUntagged = await createRow({ tags: ["lane:standard"] });
		const atPeak = makeCostSchedulingPoolGuardRunner({
			config: enabledConfig(),
			queueRepo: repo,
			base,
			now: () => new Date(at(WEDNESDAY, "07:30:00")),
		});
		expect((await atPeak(guardInput(standardTagged))).verdict).toBe("veto");
		expect(await atPeak(guardInput(standardUntagged))).toEqual({ verdict: "allow" });
	});

	it("urgent and critical priority rows are never price-deferred", async () => {
		const urgent = await createRow({ priority: "urgent", tags: ["lane:background"] });
		const critical = await createRow({ priority: "critical", tags: ["lane:background", "provider:deepseek"] });
		const untagged = await createRow({});
		const runner = makeCostSchedulingPoolGuardRunner({
			config: enabledConfig(),
			queueRepo: repo,
			base,
			now: () => new Date(at(WEDNESDAY, "07:30:00")),
		});
		expect(await runner(guardInput(urgent))).toEqual({ verdict: "allow" });
		expect(await runner(guardInput(critical))).toEqual({ verdict: "allow" });
		expect(await runner(guardInput(untagged))).toEqual({ verdict: "allow" });
		expect(seenInputs).toEqual([urgent, critical, untagged]);
	});

	it("vetoes an exec:batch row only while its batch checkpoint is in flight (never after completion)", async () => {
		const row = await createRow({ tags: ["exec:batch", "lane:background", "kind:summary"] });
		// The fixed "now" is 18:00 UTC; a checkpoint updated at 17:00 is one hour into its window.
		const checkpoint = (phase: BatchCheckpoint["phase"]): BatchCheckpoint => ({
			checkpointId: "cw-test",
			phase,
			updatedAt: `${WEDNESDAY}T17:00:00.000Z`,
			endpoint: "/v1/chat/completions",
			customIdToQitemId: { c1: row },
		});
		let current: BatchCheckpoint = checkpoint("submitted");
		const runner = makeCostSchedulingPoolGuardRunner({
			config: enabledConfig({ batch: { enabled: true, baseUrl: "http://127.0.0.1:1", apiKeyEnv: "X", model: "m" } }),
			queueRepo: repo,
			base,
			readBatchCheckpoints: async () => [current],
			now: () => new Date(at(WEDNESDAY, "18:00:00")),
		});
		// Off-peak and no price veto, but the batch owns the row while submitted.
		expect((await runner(guardInput(row))).verdict).toBe("veto");
		current = checkpoint("completed");
		const allowed = await runner(guardInput(row));
		expect(allowed).toEqual({ verdict: "allow" });
		expect(seenInputs).toEqual([row]);
	});
});

describe("cost-window-batch watchdog policy", () => {
	let db: Database.Database;
	let repo: QueueRepository;
	let jobs: WatchdogJobsRepository;
	let server: MockBatchServer;
	let checkpointDir: string;
	let started: { baseUrl: string; port: number } | null = null;

	const enabledBatchConfig = (baseUrl: string): CostSchedulingConfig => ({
		enabled: true,
		defaultProvider: "deepseek",
		deepseekHolidays: [],
		batch: { enabled: true, baseUrl, apiKeyEnv: "TEST_BATCH_KEY", model: "mock-model" },
		retrySeconds: 60,
	});

	beforeEach(async () => {
		db = createAllMigrationsTestDb();
		repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: (() => ({ ok: true, entities: [] })) as never });
		jobs = new WatchdogJobsRepository(db);
		server = new MockBatchServer({ pollsBeforeComplete: 2 });
		checkpointDir = await mkdtemp(join(tmpdir(), "cost-window-batch-"));
	});
	afterEach(async () => {
		await server.close();
		db.close();
		rmSync(checkpointDir, { recursive: true, force: true });
		clearProviderHolidays();
	});

	const createBatchRow = async (options: { qitemId?: string; priority?: "routine" | "urgent"; tags?: string[]; body?: string } = {}) =>
		(await repo.create({
			...(options.qitemId !== undefined ? { qitemId: options.qitemId } : {}),
			sourceSession: "orch@rig-a",
			destinationSession: "dev-impl@rig-a",
			body: options.body ?? "Review PR #482 carefully",
			summary: "batch work",
			...(options.priority !== undefined ? { priority: options.priority } : {}),
			tags: ["exec:batch", ...(options.tags ?? [])],
			nudge: false,
		})).qitemId;

	const run = (config: CostSchedulingConfig, opts: { maxPollAttempts?: number } = {}) =>
		runCostWindowBatch({
			readConfig: () => config,
			queueRepo: repo,
			checkpointDir,
			env: { TEST_BATCH_KEY: "test-key" },
			fetchImpl: fetch,
			pollIntervalMs: 10,
			maxPollAttempts: opts.maxPollAttempts ?? 50,
		});

	it("armCostWindowBatch ensures exactly one active job for the policy", () => {
		const first = armCostWindowBatch({ jobsRepo: jobs, checkpointDir });
		expect(first).not.toBeNull();
		const active = () => jobs.listActive().filter((job) => job.policy === "cost-window-batch");
		expect(active()).toHaveLength(1);
		expect(active()[0]!.intervalSeconds).toBe(300);
		const second = armCostWindowBatch({ jobsRepo: jobs, checkpointDir });
		expect(second?.jobId).toBe(first?.jobId);
		expect(active()).toHaveLength(1);
	});

	it("the policy wrapper skips when disabled and never throws", async () => {
		const row = await createBatchRow();
		const policy = makeCostWindowBatchPolicy({
			readConfig: () => COST_SCHEDULING_DISABLED,
			queueRepo: repo,
			checkpointDir,
			env: {},
		});
		const evaluation = await policy.evaluate({ jobId: "j1" } as never);
		expect(evaluation.action).toBe("skip");
		expect(evaluation.action === "skip" && evaluation.reason).toContain("disabled");
		// Nothing happened: no checkpoints, no notes, the row is untouched.
		expect(await new FileBatchCheckpointStore(checkpointDir).list()).toEqual([]);
		expect(repo.listTransitions(row).map((t) => t.transitionNote ?? "").some((note) => note.startsWith("cost-window-batch"))).toBe(false);
	});

	it("submits eligible exec:batch rows to the batch endpoint, records results durably, and never closes rows", async () => {
		started = await server.start();
		const config = enabledBatchConfig(started.baseUrl);
		const eligible1 = await createBatchRow({ qitemId: "cw-1", tags: ["lane:background", "kind:summary"], body: "Summarize the week" });
		const eligible2 = await createBatchRow({ qitemId: "cw-2", tags: ["kind:triage"], body: "Triage issues 120-134" });
		const urgent = await createBatchRow({ qitemId: "cw-3", priority: "urgent", tags: ["kind:summary"] });
		const ineligible = await createBatchRow({ qitemId: "cw-4", tags: ["kind:incident_hotfix"] });

		const result = await run(config);
		expect(result.state).toBe("ran");
		expect(result.eligible).toBe(2);
		expect(result.submitted).toBe(2);
		expect(result.notes).toBe(2);
		expect(server.stats.filesUploaded).toBe(1);
		expect(server.stats.batchesCreated).toBe(1);

		// Results durably recorded: a completed checkpoint, a results file, and one note per row.
		const store = new FileBatchCheckpointStore(checkpointDir);
		const checkpoints = await store.list();
		expect(checkpoints).toHaveLength(1);
		expect(checkpoints[0]!.phase).toBe("completed");
		expect(Object.values(checkpoints[0]!.customIdToQitemId).sort()).toEqual(["cw-1", "cw-2"]);
		const files = await readdir(checkpointDir);
		expect(files.some((name) => name.startsWith("results-") && name.endsWith(".json"))).toBe(true);
		for (const qitemId of [eligible1, eligible2]) {
			const notes = repo.listTransitions(qitemId).map((t) => t.transitionNote ?? "");
			expect(notes.some((note) => note.startsWith("cost-window-batch: succeeded"))).toBe(true);
			expect(repo.getById(qitemId)?.state).toBe("pending");
		}

		// The next tick resubmits nothing: the rows are already covered by a checkpoint.
		const again = await run(config);
		expect(again.state).toBe("idle");
		expect(server.stats.batchesCreated).toBe(1);
		// An urgent or ineligible row was never submitted.
		const submittedIds = JSON.stringify(checkpoints);
		expect(submittedIds).not.toContain(urgent);
		expect(submittedIds).not.toContain(ineligible);
	}, 30_000);

	it("resumes a submitted checkpoint from an earlier tick instead of resubmitting", async () => {
		await createBatchRow({ qitemId: "cw-r", tags: ["kind:summary"] });
		started = await server.start();
		// pollsBeforeComplete is 2: one poll cannot finish the batch, so the first tick's poll
		// budget runs out with the checkpoint submitted (a transient failure, not a batch failure).
		const first = await run(enabledBatchConfig(started.baseUrl), { maxPollAttempts: 1 });
		expect(first.state).toBe("failed");
		expect(first.submitted).toBe(0);
		const store = new FileBatchCheckpointStore(checkpointDir);
		const afterFirst = await store.list();
		expect(afterFirst).toHaveLength(1);
		expect(afterFirst[0]!.phase).toBe("submitted");
		expect(server.stats.filesUploaded).toBe(1);
		expect(server.stats.batchesCreated).toBe(1);
		expect(afterFirst[0]!.customIdToQitemId).toEqual({ "cw-r": "cw-r" });

		// Second tick: same rows, fresh poll budget -> resume, complete, record; no new upload.
		const second = await run(enabledBatchConfig(started.baseUrl));
		expect(second.state).toBe("ran");
		expect(second.submitted).toBe(0);
		expect(second.completed).toBe(1);
		expect(server.stats.filesUploaded).toBe(1);
		expect(server.stats.batchesCreated).toBe(1);
		const afterSecond = await store.list();
		expect(afterSecond[0]!.phase).toBe("completed");
		expect(afterSecond[0]!.results).toHaveLength(1);
		expect(repo.listTransitions("cw-r").map((t) => t.transitionNote ?? "").some((note) => note.startsWith("cost-window-batch:"))).toBe(true);
	}, 30_000);

	it("marks a stale submitted checkpoint failed so its rows go back to seat dispatch", async () => {
		await createBatchRow({ qitemId: "cw-s" });
		const store = new FileBatchCheckpointStore(checkpointDir);
		await store.save({
			checkpointId: "cw-stale",
			phase: "submitted",
			updatedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
			endpoint: "/v1/chat/completions",
			customIdToQitemId: { c: "cw-s" },
		});
		started = await server.start();
		const result = await run(enabledBatchConfig(started.baseUrl));
		// The stale checkpoint is retired; the row it covered is not resubmitted (it failed once).
		expect(result.failed).toBe(1);
		expect(result.submitted).toBe(0);
		const retired = await store.load("cw-stale");
		expect(retired?.phase).toBe("failed");
		expect(retired?.error).toContain("24h");
		expect(server.stats.batchesCreated).toBe(0);
	}, 30_000);
});
