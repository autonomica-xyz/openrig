// The cost-scheduling hook into the seat pool's dispatch guard (#4061's runner). Opt-in: the
// daemon composes it only when cost scheduling is enabled, and when it is off the executor keeps
// exactly the plain `runSeatPoolDispatchGuard` runner.
//
// Before a planned pool move it reads the row (priority, tags, targetRepo) and asks the
// off-peak scheduler for a price verdict. Tag conventions, kept deliberately simple:
//   lane:urgent | lane:background | lane:standard   — the urgency lane (priority urgent/critical
//                                                       always reads urgent regardless of tags)
//   provider:<id>                                   — the row's preferred provider
//   exec:batch                                      — the row belongs to the async Batch API lane
//
// Price deferral applies only to rows tagged lane:background (any provider resolution) and to
// standard-lane rows that carry a provider:<id> tag. Untagged rows and urgent/critical rows are
// never price-deferred: they fall straight through to the configured external dispatch_guard.
// The provider is the provider:<id> tag, else config.defaultProvider, else none — a no-window
// provider, which the scheduler never defers for price.
//
// Concurrency: the pool hook does NOT throttle. There is no reliable per-provider in-flight
// count at this seam (pool rows don't name providers), so the scheduler is asked with no
// in-flight counts and only a price deferral can veto. Concurrency caps still apply wherever
// in-flight counts exist (scheduleQueue).
//
// A row tagged exec:batch is additionally vetoed while an async batch checkpoint covers it and
// is still in flight (uploaded/submitted, younger than the 24h completion window), so a seat
// doesn't redo work the Batch API owns. The veto lapses when the batch completes, fails or
// ages out, so the row is never starved: a seat may pick it up then.
//
// A veto carries the deferUntil timestamp in its message, matching exit 75's semantics (the row
// is skipped this cycle and planned again on the next one). Any error inside the hook falls
// through to the external guard: a broken hook never freezes a pool.

import type { CostSchedulingConfig } from "./cost-scheduling-config.js";
import type { QueueRepository } from "./queue-repository.js";
import { resolveUrgencyLane, scheduleWorkItem, type ProviderId, type SchedulableWorkItem, type UrgencyLane } from "./offpeak-scheduler.js";
import { batchInFlightQitems, BATCH_IN_FLIGHT_MAX_AGE_MS, type BatchCheckpoint } from "./batch-api-executor.js";
import type { SeatPoolDispatchGuardInput, SeatPoolDispatchGuardRunner, SeatPoolDispatchGuardVerdict } from "./seat-pool-dispatch-guard.js";

export interface CostSchedulingPoolGuardDeps {
  config: CostSchedulingConfig;
  queueRepo: Pick<QueueRepository, "getById">;
  /** The configured external dispatch_guard runner (runSeatPoolDispatchGuard); called whenever the hook allows. */
  base: SeatPoolDispatchGuardRunner;
  /** Lists the batch checkpoints, for the exec:batch in-flight veto; omitted disables that veto. */
  readBatchCheckpoints?: () => Promise<readonly BatchCheckpoint[]>;
  now?: () => Date;
}

/** Maps a queue row (priority, tags) to the scheduler's lane. */
export function laneForRow(priority: string | null | undefined, tags: readonly (string | null)[]): UrgencyLane {
  return resolveUrgencyLane(priority, tags);
}

function providerTag(tags: readonly (string | null)[]): string | null {
  for (const tag of tags) {
    if (typeof tag === "string" && tag.startsWith("provider:")) return tag.slice("provider:".length);
  }
  return null;
}

/** The work item the scheduler is asked about: token estimates are unknown here (0s), so the
 *  decision's costs are placeholders and only the action and deferUntil are consumed. */
function schedulableItem(row: { qitemId: string; priority: string | null; tags: string[] | null; summary: string | null }, config: CostSchedulingConfig): SchedulableWorkItem | null {
  const tags = row.tags ?? [];
  const provider = providerTag(tags) ?? config.defaultProvider;
  if (provider === null) return null; // no provider and no default: never price-deferred
  return {
    qitemId: row.qitemId,
    title: row.summary ?? row.qitemId,
    lane: laneForRow(row.priority, tags),
    preferredProvider: provider as ProviderId,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
  };
}

/** Only these rows are ever price-deferred by the pool hook (see the module comment). */
export function priceDeferralCandidate(item: SchedulableWorkItem, row: { tags: string[] | null }): boolean {
  const taggedProvider = providerTag(row.tags ?? []) !== null;
  return item.lane === "background" || (item.lane === "standard" && taggedProvider);
}

export function makeCostSchedulingPoolGuardRunner(deps: CostSchedulingPoolGuardDeps): SeatPoolDispatchGuardRunner {
  const now = deps.now ?? (() => new Date());
  return async (input: SeatPoolDispatchGuardInput): Promise<SeatPoolDispatchGuardVerdict> => {
    if (!deps.config.enabled) return deps.base(input);
    // A read that fails here is an ordinary guard error: the move goes ahead (askGuard's rule).
    let row: Awaited<ReturnType<typeof deps.queueRepo.getById>> = null;
    try {
      row = deps.queueRepo.getById(input.qitemId);
    } catch {
      return deps.base(input);
    }
    if (row === null || row.state !== "pending") return deps.base(input);
    const tags = row.tags ?? [];

    // The async Batch API lane owns this row while its batch is in flight.
    if (deps.config.batch?.enabled === true && tags.includes("exec:batch") && deps.readBatchCheckpoints !== undefined) {
      try {
        const checkpoints = await deps.readBatchCheckpoints();
        const covering = batchInFlightQitems(checkpoints, now()).get(input.qitemId);
        if (covering !== undefined) {
          return {
            verdict: "veto",
            message: `qitem ${input.qitemId} vetoed: async batch ${covering.checkpointId} in flight (updated ${covering.updatedAt}); it completes, fails or ages out within ${BATCH_IN_FLIGHT_MAX_AGE_MS / 3_600_000}h`,
          };
        }
      } catch {
        // Unreadable checkpoints never block a move.
      }
    }

    const item = schedulableItem(row, deps.config);
    if (item === null || !priceDeferralCandidate(item, { tags })) return deps.base(input);

    const decision = scheduleWorkItem(item, { atUtc: now(), retrySeconds: deps.config.retrySeconds });
    if (decision.action !== "defer" || decision.deferUntil === null) return deps.base(input);
    return {
      verdict: "veto",
      message: `cost scheduling vetoed moving ${input.qitemId}: ${decision.reason}; deferUntil=${decision.deferUntil}`,
    };
  };
}
