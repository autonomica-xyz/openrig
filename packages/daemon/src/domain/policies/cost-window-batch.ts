// Cost-window batch: the async Batch API lane (50% off) for pending queue rows tagged exec:batch.
// One opt-in watchdog job (cost scheduling enabled AND batch enabled in the config), evaluated
// every few minutes on the ordinary watchdog substrate — no timer of its own.
//
// Per evaluation:
//  - disabled (either switch off) -> skip, nothing touched;
//  - submitted checkpoints from earlier ticks are resumed (polled to completion) instead of
//    resubmitting; a batch that reached a terminal failure state, or aged past the 24h
//    completion window, is marked failed and its rows go back to ordinary seat dispatch;
//  - pending rows tagged exec:batch (priority not urgent/critical) are classified
//    (classifyBatchEligibility); eligible ones not already covered by any checkpoint are
//    grouped per model (tag model:<id>, else the configured model; the configured endpoint is
//    one provider) and submitted through BatchApiExecutor with the API key read from the env
//    var the config names — the key value is never logged;
//  - on completion the results are recorded durably: one results JSON per checkpoint under
//    <OPENRIG_HOME>/cost-scheduling/batch, plus one transition note per qitem through the
//    queue's appendNotesIfLive (notes only: row state is never changed, rows are never closed,
//    so a seat can still pick the row up);
//  - failures mark the checkpoint failed and leave the rows untouched; a failed batch's rows
//    are not resubmitted automatically (delete the checkpoint file to retry);
//  - never throws: every problem is a skip with a reason.

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CostSchedulingConfig } from "../cost-scheduling-config.js";
import { loadCostSchedulingConfig } from "../cost-scheduling-config.js";
import type { CompactQueueItem, QueueItem, QueueRepository } from "../queue-repository.js";
import type { WatchdogJobsRepository } from "../watchdog-jobs-repository.js";
import {
  BatchApiExecutor,
  BatchTerminalFailureError,
  FileBatchCheckpointStore,
  classifyBatchEligibility,
  type BatchCandidateItem,
  type BatchCheckpoint,
  type BatchJobItemResult,
  type BatchRequestItem,
  type WorkItemKind,
} from "../batch-api-executor.js";
import { resolveUrgencyLane } from "../offpeak-scheduler.js";
import type { Policy, PolicyJob, PolicyEvaluation } from "./types.js";

export const COST_WINDOW_BATCH_POLICY = "cost-window-batch";
/** The job's anchor: member@rig shape, the policy as the member slug (the parked-owner pattern). */
export const COST_WINDOW_BATCH_TARGET = "cost-scheduling@openrig";
export const COST_WINDOW_BATCH_INTERVAL_SECONDS = 300;
const LIST_LIMIT = 200;
const NOTE_ACTOR = "daemon@kernel";
const DEFAULT_SYSTEM_PROMPT = "You are an OpenRig background batch worker; complete the task in the prompt and report the outcome.";
const KINDS: ReadonlySet<string> = new Set([
  "pr_review", "triage", "security_audit", "codebase_audit", "doc_check", "summary",
  "interactive_coding", "multi_turn_debug", "incident_hotfix",
]);

export function costWindowBatchSpecYaml(checkpointDir: string): string {
  return [
    `policy: ${COST_WINDOW_BATCH_POLICY}`,
    "target:",
    `  session: ${COST_WINDOW_BATCH_TARGET}`,
    "context:",
    `  checkpointDir: "${checkpointDir}"`,
  ].join("\n");
}

/** Ensures exactly one active job for the policy (an operator-stopped one stays stopped).
 *  Called at daemon start only when cost scheduling and batch are both enabled. */
export function armCostWindowBatch(input: {
  jobsRepo: Pick<WatchdogJobsRepository, "ensureAutoRegistrationAtStartup">;
  checkpointDir: string;
  intervalSeconds?: number;
  warn?: (message: string) => void;
}): { jobId: string } | null {
  const job = input.jobsRepo.ensureAutoRegistrationAtStartup({
    policy: COST_WINDOW_BATCH_POLICY,
    specYaml: costWindowBatchSpecYaml(input.checkpointDir),
    targetSession: COST_WINDOW_BATCH_TARGET,
    intervalSeconds: input.intervalSeconds ?? COST_WINDOW_BATCH_INTERVAL_SECONDS,
    registeredBySession: "daemon@kernel",
  }, input.warn ?? ((message) => console.warn(message)));
  return job === null ? null : { jobId: job.jobId };
}

export interface CostWindowBatchRunResult {
  state: "disabled" | "idle" | "ran" | "failed";
  reason: string;
  eligible: number;
  submitted: number;
  completed: number;
  failed: number;
  notes: number;
}

export interface RunCostWindowBatchInput {
  /** Re-read each tick so an operator can turn the feature off with the file. */
  readConfig: () => CostSchedulingConfig;
  queueRepo: Pick<QueueRepository, "list" | "getById" | "appendNotesIfLive">;
  /** Checkpoints and results live here (OPENRIG_HOME/cost-scheduling/batch). */
  checkpointDir: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

function tagValue(tags: readonly string[], prefix: string): string | null {
  for (const tag of tags) if (tag.startsWith(prefix)) return tag.slice(prefix.length);
  return null;
}

function customIdFor(qitemId: string): string {
  return qitemId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/** The rows a checkpoint covers, by its custom-id map. */
function checkpointQitems(checkpoint: BatchCheckpoint): string[] {
  return [...new Set(Object.values(checkpoint.customIdToQitemId))];
}

function noteForResult(checkpointId: string, result: BatchJobItemResult): string {
  const detail = result.status === "succeeded"
    ? `succeeded (${result.totalTokens} tokens, 50% batch discount)`
    : `failed${result.error === null ? "" : `: ${result.error}`}`;
  // One bounded line, like every other transition note.
  return `cost-window-batch: ${detail} in batch ${checkpointId}; results under cost-scheduling/batch`;
}

/** One evaluation of the batch lane. Never throws. */
export async function runCostWindowBatch(input: RunCostWindowBatchInput): Promise<CostWindowBatchRunResult> {
  const empty = (state: CostWindowBatchRunResult["state"], reason: string): CostWindowBatchRunResult =>
    ({ state, reason, eligible: 0, submitted: 0, completed: 0, failed: 0, notes: 0 });
  let config: CostSchedulingConfig;
  try {
    config = input.readConfig();
  } catch {
    return empty("failed", "the cost-scheduling config could not be read");
  }
  if (!config.enabled) return empty("disabled", "cost scheduling is disabled");
  const batch = config.batch;
  if (batch === null || !batch.enabled) return empty("disabled", "the batch lane is disabled");

  const now = input.now ?? (() => new Date());
  const env = input.env ?? process.env;
  const apiKey = env[batch.apiKeyEnv];
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    return empty("failed", `the batch API key env var ${batch.apiKeyEnv} is not set`);
  }

  const store = new FileBatchCheckpointStore(input.checkpointDir);
  const executor = new BatchApiExecutor({
    baseUrl: batch.baseUrl,
    apiKey,
    checkpointStore: store,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    pollIntervalMs: input.pollIntervalMs ?? 5_000,
    maxPollAttempts: input.maxPollAttempts ?? 12,
  });

  const result: CostWindowBatchRunResult = { state: "idle", reason: "", eligible: 0, submitted: 0, completed: 0, failed: 0, notes: 0 };
  const failures: string[] = [];

  // 1. Resume what earlier ticks submitted; stale (past the 24h completion window) or failed
  //    ones are retired so their rows go back to ordinary seat dispatch.
  let checkpoints: BatchCheckpoint[] = [];
  try {
    checkpoints = await store.list();
  } catch {
    return empty("failed", "the batch checkpoints could not be read");
  }
  const covered = new Set<string>();
  for (const checkpoint of checkpoints) {
    for (const qitemId of checkpointQitems(checkpoint)) covered.add(qitemId);
  }
  for (const checkpoint of checkpoints) {
    if (checkpoint.phase !== "uploaded" && checkpoint.phase !== "submitted") continue;
    const ageMs = now().getTime() - Date.parse(checkpoint.updatedAt);
    if (Number.isNaN(ageMs) || ageMs > 24 * 60 * 60 * 1000) {
      await store.save({ ...checkpoint, phase: "failed", error: "past the 24h batch completion window", updatedAt: now().toISOString() });
      result.failed += 1;
      continue;
    }
    try {
      const resumed = await executor.resumeBatch(checkpoint.checkpointId);
      result.completed += 1;
      result.notes += await recordResults(input, resumed.checkpoint, resumed.results);
    } catch (error) {
      if (error instanceof BatchTerminalFailureError) {
        // A terminal failure at the provider: the batch owns nothing any more.
        await store.save({ ...checkpoint, phase: "failed", error: error.message, updatedAt: now().toISOString() });
        result.failed += 1;
      } else {
        // Transient (poll budget spent, endpoint hiccup): the checkpoint stays as it is.
        failures.push(`${checkpoint.checkpointId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // 2. Pending exec:batch rows, not urgent/critical, not already covered by a checkpoint.
  let rows: CompactQueueItem[] = [];
  try {
    rows = input.queueRepo.list({ state: "pending", tag: "exec:batch", limit: LIST_LIMIT, compact: true });
  } catch {
    return { ...result, state: "failed", reason: "the pending exec:batch rows could not be listed" };
  }
  const candidates: BatchCandidateItem[] = [];
  for (const row of rows) {
    if (row.priority === "urgent" || row.priority === "critical") continue;
    const tags = row.tags ?? [];
    const kindTag = tagValue(tags, "kind:");
    const kind = kindTag !== null && KINDS.has(kindTag) ? (kindTag as WorkItemKind) : "summary";
    candidates.push({
      qitemId: row.qitemId,
      title: row.summary ?? row.qitemId,
      kind,
      lane: resolveUrgencyLane(row.priority, tags),
      repo: row.targetRepo ?? undefined,
      model: tagValue(tags, "model:") ?? batch.model,
    });
  }
  const eligible = candidates.filter((candidate) => !covered.has(candidate.qitemId)
    && classifyBatchEligibility(candidate).eligible);
  result.eligible = eligible.length;

  // 3. One batch per model group (the configured endpoint serves one provider).
  const byModel = new Map<string, BatchCandidateItem[]>();
  for (const candidate of eligible) {
    const model = candidate.model ?? batch.model;
    const group = byModel.get(model) ?? [];
    group.push(candidate);
    byModel.set(model, group);
  }
  for (const [model, group] of byModel.entries()) {
    const requests: BatchRequestItem[] = [];
    for (const candidate of group) {
      const row = readRow(input, candidate.qitemId);
      if (row === null) continue; // closed or gone between the list and this read
      requests.push({
        qitemId: candidate.qitemId,
        customId: customIdFor(candidate.qitemId),
        repo: candidate.repo ?? row.targetRepo ?? "unknown",
        model,
        systemPrompt: batch.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        userPrompt: row.body !== "" ? row.body : (row.summary ?? candidate.title),
      });
    }
    if (requests.length === 0) continue;
    const checkpointId = `cw-${now().getTime().toString(36)}-${randomUUID().slice(0, 8)}`;
    try {
      const executed = await executor.executeBatch(requests, { checkpointId, metadata: { source: COST_WINDOW_BATCH_POLICY } });
      result.submitted += requests.length;
      result.completed += 1;
      result.notes += await recordResults(input, executed.checkpoint, executed.results);
    } catch (error) {
      failures.push(`${checkpointId}: ${error instanceof Error ? error.message : String(error)}`);
      // A terminal failure (or a batch that never got off the ground) is failed: its rows go back
      // to seat dispatch and are not resubmitted. A submitted/uploaded checkpoint that merely ran
      // out of poll budget stays as it is — the next tick resumes it instead of resubmitting.
      const saved = await store.load(checkpointId);
      const transient = !(error instanceof BatchTerminalFailureError)
        && (saved?.phase === "submitted" || saved?.phase === "uploaded");
      if (saved !== null && !transient) {
        await store.save({ ...saved, phase: "failed", error: error instanceof Error ? error.message : String(error), updatedAt: now().toISOString() });
      }
    }
  }

  if (failures.length > 0) return { ...result, state: "failed", reason: `batch problems: ${failures.join("; ").slice(0, 200)}` };
  if (result.submitted === 0 && result.completed === 0 && result.failed === 0) {
    return { ...result, state: "idle", reason: eligible.length === 0 ? "no eligible exec:batch rows" : "eligible rows already covered by a checkpoint" };
  }
  return { ...result, state: "ran", reason: `${result.submitted} submitted, ${result.completed} batches completed, ${result.failed} failed, ${result.notes} notes` };
}

/** Reads one full row for its body; null when it is gone or unreadable. */
function readRow(input: RunCostWindowBatchInput, qitemId: string): QueueItem | null {
  try {
    return input.queueRepo.getById(qitemId);
  } catch {
    return null;
  }
}

/** Durably records a completed batch: one results JSON under the checkpoint dir, plus one
 *  transition note per row (notes only — the row's state is never changed here). */
async function recordResults(input: RunCostWindowBatchInput, checkpoint: BatchCheckpoint, results: readonly BatchJobItemResult[]): Promise<number> {
  if (checkpoint.phase !== "completed") return 0;
  try {
    await mkdir(input.checkpointDir, { recursive: true });
    const path = join(input.checkpointDir, `results-${checkpoint.checkpointId}.json`);
    await writeFile(path, JSON.stringify({ recordedAt: new Date().toISOString(), checkpoint }, null, 2), "utf8");
  } catch {
    // The checkpoint file itself still holds the results; the notes below say where to look.
  }
  let written = 0;
  for (const item of results) {
    try {
      written += input.queueRepo.appendNotesIfLive(item.qitemId, NOTE_ACTOR, [noteForResult(checkpoint.checkpointId, item)]);
    } catch {
      // A row that cannot be noted keeps its results in the files only.
    }
  }
  return written;
}

/** Watchdog-engine wrapper: the scheduler's cadence drives evaluation; every outcome is a skip. */
export function makeCostWindowBatchPolicy(deps: RunCostWindowBatchInput): Policy {
  return {
    name: COST_WINDOW_BATCH_POLICY,
    async evaluate(_job: PolicyJob): Promise<PolicyEvaluation> {
      try {
        const r = await runCostWindowBatch(deps);
        return { action: "skip", reason: `cost-window-batch ${r.state}: ${r.reason}` };
      } catch (error) {
        return { action: "skip", reason: `cost-window-batch failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  } as Policy;
}

/** The config reader the daemon composes: env + OPENRIG_HOME file, warned once per problem. */
export function daemonConfigReader(home: string): () => CostSchedulingConfig {
  return () => loadCostSchedulingConfig({ env: process.env, home });
}
