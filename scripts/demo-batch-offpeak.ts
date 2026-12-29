/**
 * Standalone demo: OpenRig off-peak scheduling + Batch API execution.
 * Run with: npx tsx scripts/demo-batch-offpeak.ts
 * Uses only local domain modules + a MockBatchServer; no network or API keys.
 *
 * Verified Dec 2026 windows: DeepSeek peaks Mon-Fri 01:00-04:00 and 06:00-10:00 UTC (holidays
 * off-peak), Z.ai GLM Coding Plan peaks Mon-Fri 06:00-10:00 UTC only, OpenAI/xAI have no
 * time-of-day window. The peak timestamp is Wednesday 2026-12-30 07:30 UTC, where DeepSeek and
 * Z.ai are both genuinely at peak; 18:00 UTC is off-peak for both.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_PROVIDER_PROFILES,
	evaluatePricingWindow,
	scheduleQueue,
	type CostSavingsSummary,
	type ScheduleDecision,
	type SchedulableWorkItem,
} from "../packages/daemon/src/domain/offpeak-scheduler.js";
import {
	BatchApiExecutor,
	FileBatchCheckpointStore,
	classifyBatchEligibility,
	groupBySharedPrefix,
	type BatchCandidateItem,
	type BatchRequestItem,
	type PrefixGroup,
} from "../packages/daemon/src/domain/batch-api-executor.js";
import { MockBatchServer } from "../packages/daemon/test/helpers/mock-batch-server.js";

const BUDGET_USD = 200;

// 2027-01-01 (Friday) is a Chinese public holiday: DeepSeek's weekday peak windows are suppressed.
const DEEPSEEK_HOLIDAYS = ["2027-01-01"];

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
	const widths = header.map((column, index) => Math.max(column.length, ...rows.map((row) => row[index]?.length ?? 0)));
	const line = (cells: readonly string[]): string => cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join("  ");
	return [line(header), widths.map((width) => "-".repeat(width)).join("--"), ...rows.map(line)].join("\n");
}

const usd = (value: number): string => `$${value.toFixed(4)}`;

const WORK_ITEMS: readonly SchedulableWorkItem[] = [
	{ qitemId: "qi-101", title: "Hotfix DB migration", lane: "urgent", preferredProvider: "deepseek", estimatedInputTokens: 240_000, estimatedOutputTokens: 48_000 },
	{ qitemId: "qi-102", title: "Nightly codebase audit", lane: "background", preferredProvider: "deepseek", estimatedInputTokens: 1_800_000, estimatedOutputTokens: 320_000, allowFallbackOnPeak: true },
	{ qitemId: "qi-103", title: "Triage issue backlog", lane: "standard", preferredProvider: "deepseek", estimatedInputTokens: 520_000, estimatedOutputTokens: 95_000, allowFallbackOnPeak: true },
	{ qitemId: "qi-104", title: "Weekly digest summary", lane: "background", preferredProvider: "zai-v3", estimatedInputTokens: 640_000, estimatedOutputTokens: 110_000 },
	{ qitemId: "qi-105", title: "PR review wave #48", lane: "standard", preferredProvider: "openai", estimatedInputTokens: 900_000, estimatedOutputTokens: 180_000, allowFallbackOnPeak: true },
	{ qitemId: "qi-106", title: "Security audit scan", lane: "background", preferredProvider: "deepseek", estimatedInputTokens: 1_200_000, estimatedOutputTokens: 240_000, allowFallbackOnPeak: true },
	{ qitemId: "qi-107", title: "Incident postmortem fix", lane: "urgent", preferredProvider: "xai", estimatedInputTokens: 300_000, estimatedOutputTokens: 60_000 },
	{ qitemId: "qi-108", title: "Docs freshness check", lane: "standard", preferredProvider: "zai-v3", estimatedInputTokens: 410_000, estimatedOutputTokens: 70_000 },
];

const CANDIDATES: readonly BatchCandidateItem[] = [
	{ qitemId: "qi-102", title: "Nightly codebase audit", kind: "codebase_audit", lane: "background", repo: "openrig/core", systemPrompt: "You are a meticulous codebase auditor. Audit the repository for dead code, stale TODOs and drift.", userPrompt: "Audit module: scheduler", model: "deepseek-chat", estimatedInputTokens: 1_800_000, estimatedOutputTokens: 320_000 },
	{ qitemId: "qi-103", title: "Triage issue backlog", kind: "triage", lane: "standard", repo: "openrig/core", systemPrompt: "You are a meticulous codebase auditor. Audit the repository for dead code, stale TODOs and drift.", userPrompt: "Triage issues 120-134", model: "deepseek-chat" },
	{ qitemId: "qi-104", title: "Weekly digest summary", kind: "summary", lane: "background", repo: "openrig/docs", systemPrompt: "You summarize engineering activity crisply for a weekly digest.", userPrompt: "Summarize week 52", model: "glm-4.7" },
	{ qitemId: "qi-105", title: "PR review wave #48", kind: "pr_review", lane: "standard", repo: "openrig/ui", systemPrompt: "You are a strict PR reviewer. Flag blocking issues only.", userPrompt: "Review PR #482", model: "gpt-5.2" },
	{ qitemId: "qi-106", title: "Security audit scan", kind: "security_audit", lane: "background", repo: "openrig/core", systemPrompt: "You are a meticulous codebase auditor. Audit the repository for dead code, stale TODOs and drift.", userPrompt: "Audit auth surface FAIL_MARKER", model: "deepseek-chat" },
	{ qitemId: "qi-107", title: "Incident postmortem fix", kind: "incident_hotfix", lane: "urgent", repo: "openrig/core", systemPrompt: "You hotfix live incidents.", userPrompt: "Patch rollback path", model: "grok-4" },
	{ qitemId: "qi-108", title: "Docs freshness check", kind: "doc_check", lane: "standard", repo: "openrig/docs", systemPrompt: "You summarize engineering activity crisply for a weekly digest.", userPrompt: "Check docs staleness", model: "glm-4.7" },
];

function printWindowLine(provider: string, at: string, holidays?: readonly string[]): void {
	const evaluation = evaluatePricingWindow(provider, at, undefined, holidays);
	const state = evaluation.isOffPeak ? "OFF-PEAK" : evaluation.atPeak ? "PEAK    " : "NO-WIN  ";
	const next = evaluation.nextOffPeakStartUtc === null ? "-" : evaluation.nextOffPeakStartUtc.slice(11, 16) + "Z";
	console.log(`  ${provider.padEnd(10)} -> ${state} ${evaluation.multiplier.toFixed(2)}x  cap=${evaluation.effectiveConcurrencyCap}  nextOffPeak=${next}  (${evaluation.activeWindowLabel})`);
}

function printDecisions(title: string, decisions: readonly ScheduleDecision[], summary: CostSavingsSummary): void {
	console.log(`\n${title}`);
	console.log(
		table(
			["qitem", "lane", "pref", "action", "assigned", "x", "cap", "baseline", "sched", "saved", "deferUntil"],
			decisions.map((decision) => [
				decision.qitemId,
				decision.lane,
				decision.preferredProvider,
				decision.action,
				decision.assignedProvider,
				decision.multiplier.toFixed(2),
				String(decision.effectiveConcurrencyCap),
				usd(decision.baselineCostUsd),
				usd(decision.scheduledCostUsd),
				usd(decision.estimatedSavingsUsd),
				decision.deferUntil ?? "-",
			]),
		),
	);
	console.log(
		`  Totals: ${summary.dispatchedNow} now / ${summary.rerouted} rerouted / ${summary.deferred} deferred  |  baseline ${usd(summary.baselinePeakCostUsd)} -> optimized ${usd(summary.optimizedCostUsd)}  |  saved ${usd(summary.totalSavingsUsd)} (${summary.savingsPercent.toFixed(1)}%, ${summary.effectiveTokenMultiplier.toFixed(2)}x effective multiplier)`,
	);
}

function printPrefixGroups(groups: readonly PrefixGroup[]): void {
	console.log("\nPrefix-cache grouping (contiguous repo+systemPrompt runs)");
	console.log(
		table(
			["repo", "hash", "items", "cacheHit", "customIds"],
			groups.map((group) => [group.repo, group.systemPromptHash.slice(0, 10), String(group.itemCount), `${(group.estimatedCacheHitRate * 100).toFixed(0)}%`, group.customIds.join(",")]),
		),
	);
}

async function main(): Promise<void> {
	console.log("=== OpenRig Off-Peak Scheduler + Batch API demo ===");
	// Wednesday 2026-12-30: 07:30 UTC is inside both DeepSeek's and Z.ai's 06:00-10:00 morning peak.
	const peakAt = "2026-12-30T07:30:00Z";
	const offPeakAt = "2026-12-30T18:00:00Z";
	console.log(`\nProvider windows at PEAK ${peakAt} (Wednesday, in both morning peaks):`);
	for (const provider of ["deepseek", "zai-v3", "openai", "xai"]) printWindowLine(provider, peakAt);
	console.log(`\nProvider windows at OFF-PEAK ${offPeakAt} (Wednesday evening):`);
	for (const provider of ["deepseek", "zai-v3", "openai", "xai"]) printWindowLine(provider, offPeakAt);
	console.log(`\nDeepSeek on a Chinese public holiday (2027-01-01, Friday 07:30 UTC, calendar [${DEEPSEEK_HOLIDAYS.join(", ")}]):`);
	printWindowLine("deepseek", "2027-01-01T07:30:00Z", DEEPSEEK_HOLIDAYS);
	printWindowLine("zai-v3", "2027-01-01T07:30:00Z");

	const peakRun = scheduleQueue(WORK_ITEMS, { atUtc: peakAt });
	printDecisions(`\nScheduling at PEAK (${peakAt})`, peakRun.decisions, peakRun.summary);
	const qi105 = peakRun.decisions.find((decision) => decision.qitemId === "qi-105")!;
	console.log(`  qi-105 regression: OpenAI has no off-peak sync window, so it dispatches NOW at ${qi105.multiplier}x (never deferred without a deferUntil).`);
	const offPeakRun = scheduleQueue(WORK_ITEMS, { atUtc: offPeakAt });
	printDecisions(`\nScheduling at OFF-PEAK (${offPeakAt})`, offPeakRun.decisions, offPeakRun.summary);

	console.log("\nBatch eligibility classification");
	const eligibility = CANDIDATES.map((candidate) => classifyBatchEligibility(candidate));
	console.log(
		table(
			["qitem", "kind", "mode", "eligible", "reason"],
			CANDIDATES.map((candidate, index) => {
				const result = eligibility[index]!;
				return [candidate.qitemId, candidate.kind, result.executionMode, result.eligible ? "YES" : "no", result.reason];
			}),
		),
	);

	const eligible = CANDIDATES.filter((_, index) => eligibility[index]?.eligible === true);
	const requests: BatchRequestItem[] = eligible.map((candidate, index) => ({
		qitemId: candidate.qitemId,
		customId: `req-${index + 1}-${candidate.qitemId}`,
		repo: candidate.repo ?? "openrig/core",
		model: candidate.model ?? "deepseek-chat",
		systemPrompt: candidate.systemPrompt ?? "You are a helpful assistant.",
		userPrompt: candidate.userPrompt ?? candidate.title,
	}));
	const { orderedRequests, groups } = groupBySharedPrefix(requests);
	printPrefixGroups(groups);

	const server = new MockBatchServer({ pollsBeforeComplete: 2 });
	const { baseUrl, port } = await server.start();
	try {
		console.log(`\nMockBatchServer listening on ${baseUrl} (port ${port})`);
		const store = new FileBatchCheckpointStore(join(tmpdir(), "openrig-demo-checkpoints"));
		const executor = new BatchApiExecutor({ baseUrl, apiKey: "demo-key", pollIntervalMs: 15, maxPollAttempts: 100, checkpointStore: store });
		const { checkpoint, results, polls, prefixGroups } = await executor.executeBatch(orderedRequests);

		console.log("\nBatch results (checkpoint phase: " + checkpoint.phase + ", polls: " + polls + ")");
		console.log(
			table(
				["qitem", "customId", "status", "tok", "content"],
				results.map((result) => [result.qitemId, result.customId, result.status, String(result.totalTokens), (result.content ?? result.error ?? "").slice(0, 72) + "..."]),
			),
		);

		console.log("\nCheckpoint/resume proof");
		const staged = await executor.executeBatch(orderedRequests, { checkpointId: "demo-resume", stopAfterPhase: "submitted" });
		const resumed = await new BatchApiExecutor({ baseUrl, apiKey: "demo-key", pollIntervalMs: 15, maxPollAttempts: 100, checkpointStore: store }).resumeBatch("demo-resume");
		console.log(`  staged phase=${staged.checkpoint.phase}, resumed phase=${resumed.checkpoint.phase}, resumed items=${resumed.results.length}`);
		console.log(`  server stats after both runs: ${JSON.stringify(server.stats)}`);

		// Wednesday 02:30 UTC: inside DeepSeek's 01:00-04:00 early peak, Z.ai off-peak.
		const rerouteTime = "2026-12-30T02:30:00Z";
		console.log(`\nFallback reroute showcase at ${rerouteTime} (DeepSeek peak, Z.ai off-peak):`);
		for (const provider of ["deepseek", "zai-v3", "openai", "xai"]) printWindowLine(provider, rerouteTime);
		const rerouteRun = scheduleQueue(WORK_ITEMS, { atUtc: rerouteTime });
		const rerouted = rerouteRun.decisions.filter((d) => d.action === "reroute_provider");
		for (const decision of rerouted) {
			console.log(`  ${decision.qitemId}: ${decision.preferredProvider} -> ${decision.assignedProvider} (${decision.multiplier}x, saved ${usd(decision.estimatedSavingsUsd)}) — ${decision.reason}`);
		}
		const rerouteSavings = rerouted.reduce((sum, decision) => sum + decision.estimatedSavingsUsd, 0);
		console.log(`  rerouted ${rerouted.length} items, saving ${usd(rerouteSavings)} vs peak pricing`);

		const succeeded = results.filter((result) => result.status === "succeeded");
		const totalQueueTokens = WORK_ITEMS.reduce((sum, item) => sum + item.estimatedInputTokens + item.estimatedOutputTokens, 0);
		const baselineCost = peakRun.summary.baselinePeakCostUsd;
		const offPeakCost = offPeakRun.summary.optimizedCostUsd;
		// Combined off-peak + Batch API (0.5x on batch-eligible items like qi-105 OpenAI PR review)
		const combinedCost = offPeakRun.decisions.reduce((sum, d) => {
			const isBatch = eligible.some((c) => c.qitemId === d.qitemId);
			// If provider had no sync off-peak window (multiplier=1.0) and is batch-eligible, Batch API applies 0.5x
			const effective = isBatch && d.multiplier === 1 ? d.baselineCostUsd * 0.5 : d.scheduledCostUsd;
			return sum + effective;
		}, 0);
		const baselinePerM = baselineCost / (totalQueueTokens / 1_000_000);
		const offPeakPerM = offPeakCost / (totalQueueTokens / 1_000_000);
		const combinedPerM = combinedCost / (totalQueueTokens / 1_000_000);
		const fmtM = (tok: number) => `${(tok / 1_000_000).toFixed(1)}M`;

		console.log(`\nBudget token-yield comparison ($200/month across ${fmtM(totalQueueTokens)} simulated queue tokens)`);
		console.log(
			table(
				["scenario", "queue cost", "eff. $/M tok", "tokens / $200", "savings vs peak"],
				[
					["peak sync baseline (1.00x)", usd(baselineCost), usd(baselinePerM), fmtM((BUDGET_USD / baselinePerM) * 1_000_000), "0.0%"],
					["off-peak scheduling only", usd(offPeakCost), usd(offPeakPerM), fmtM((BUDGET_USD / offPeakPerM) * 1_000_000), `${(((baselineCost - offPeakCost) / baselineCost) * 100).toFixed(1)}%`],
					["off-peak + async Batch API", usd(combinedCost), usd(combinedPerM), fmtM((BUDGET_USD / combinedPerM) * 1_000_000), `${(((baselineCost - combinedCost) / baselineCost) * 100).toFixed(1)}%`],
				],
			),
		);
		const combinedGain = baselineCost / combinedCost;
		console.log(`  Combined off-peak + Batch API cuts queue spend from ${usd(baselineCost)} to ${usd(combinedCost)} (${(((baselineCost - combinedCost) / baselineCost) * 100).toFixed(1)}% saved, ${combinedGain.toFixed(2)}x more tokens per $200) with ${succeeded.length}/${results.length} mock batch items succeeded.`);
	} finally {
		await server.close();
	}
	console.log("\nMock server closed. Done.");
}

main()
	.then(() => process.exit(0))
	.catch((error: unknown) => {
		console.error("Demo failed:", error);
		process.exit(1);
	});
