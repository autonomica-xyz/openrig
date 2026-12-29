/**
 * OpenAI-compatible Batch API executor with JSONL preparation, prefix-cache-aware
 * grouping, checkpointing and resumable execution. Zero dependencies (Node built-ins).
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type WorkItemKind =
	| "pr_review"
	| "triage"
	| "security_audit"
	| "codebase_audit"
	| "doc_check"
	| "summary"
	| "interactive_coding"
	| "multi_turn_debug"
	| "incident_hotfix";

export interface BatchCandidateItem {
	qitemId: string;
	title: string;
	kind: WorkItemKind;
	lane: "urgent" | "standard" | "background";
	turns?: number;
	requiresInteractiveTools?: boolean;
	repo?: string;
	systemPrompt?: string;
	userPrompt?: string;
	model?: string;
	estimatedInputTokens?: number;
	estimatedOutputTokens?: number;
}

export interface BatchEligibilityResult {
	qitemId: string;
	eligible: boolean;
	executionMode: "async_batch" | "sync_seat";
	reason: string;
}

export interface BatchRequestItem {
	qitemId: string;
	customId: string;
	repo: string;
	model: string;
	systemPrompt: string;
	userPrompt: string;
	temperature?: number;
	maxTokens?: number;
}

export interface PrefixGroup {
	prefixKey: string;
	repo: string;
	systemPromptHash: string;
	itemCount: number;
	customIds: string[];
	estimatedCacheHitRate: number;
}

export interface BatchJobItemResult {
	qitemId: string;
	customId: string;
	status: "succeeded" | "failed";
	content: string | null;
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	error: string | null;
	batchDiscountApplied: boolean;
}

export type BatchCheckpointPhase = "prepared" | "uploaded" | "submitted" | "completed" | "failed";

/** A batch reached a terminal failure state (failed/expired/cancelled) at the provider. The
 *  caller decides what becomes of the items; poll exhaustion is NOT this (it is a plain Error). */
export class BatchTerminalFailureError extends Error {
  constructor(batchId: string, status: string) {
    super(`Batch ${batchId} reached terminal failure state "${status}"`);
    this.name = "BatchTerminalFailureError";
  }
}

export interface BatchCheckpoint {
	checkpointId: string;
	phase: BatchCheckpointPhase;
	updatedAt: string;
	endpoint: string;
	customIdToQitemId: Record<string, string>;
	inputFileId?: string;
	batchId?: string;
	outputFileId?: string;
	error?: string;
	results?: BatchJobItemResult[];
}

const SYNC_ONLY_KINDS: ReadonlySet<WorkItemKind> = new Set(["interactive_coding", "multi_turn_debug", "incident_hotfix"]);
export const DEFAULT_BATCH_ENDPOINT = "/v1/chat/completions";

export function classifyBatchEligibility(item: BatchCandidateItem): BatchEligibilityResult {
	const sync = (reason: string): BatchEligibilityResult => ({ qitemId: item.qitemId, eligible: false, executionMode: "sync_seat", reason });
	if (item.lane === "urgent") return sync(`urgent lane "${item.title}" needs an interactive seat immediately`);
	if (item.requiresInteractiveTools === true) return sync(`"${item.title}" requires interactive tool access unavailable in Batch API`);
	if (SYNC_ONLY_KINDS.has(item.kind)) return sync(`kind "${item.kind}" is conversational/incident work that must run on a sync seat`);
	if ((item.turns ?? 1) > 1) return sync(`"${item.title}" is multi-turn (${item.turns} turns); Batch API is single-turn`);
	return {
		qitemId: item.qitemId,
		eligible: true,
		executionMode: "async_batch",
		reason: `kind "${item.kind}" (${item.lane} lane) is single-turn and tool-free: ideal for 50%-off async batch`,
	};
}

function systemPromptHash(systemPrompt: string): string {
	return createHash("sha256").update(systemPrompt).digest("hex").slice(0, 16);
}

export function groupBySharedPrefix(requests: readonly BatchRequestItem[]): {
	orderedRequests: BatchRequestItem[];
	groups: PrefixGroup[];
} {
	const buckets = new Map<string, { repo: string; hash: string; items: BatchRequestItem[] }>();
	for (const req of requests) {
		const hash = systemPromptHash(req.systemPrompt);
		const key = `${req.repo}:${hash}`;
		const existing = buckets.get(key);
		if (existing) {
			existing.items.push(req);
		} else {
			buckets.set(key, { repo: req.repo, hash, items: [req] });
		}
	}
	const orderedRequests: BatchRequestItem[] = [];
	const groups: PrefixGroup[] = [];
	for (const [prefixKey, bucket] of buckets.entries()) {
		orderedRequests.push(...bucket.items);
		const itemCount = bucket.items.length;
		groups.push({
			prefixKey,
			repo: bucket.repo,
			systemPromptHash: bucket.hash,
			itemCount,
			customIds: bucket.items.map((item) => item.customId),
			estimatedCacheHitRate: itemCount > 1 ? Math.min(0.95, (itemCount - 1) / itemCount) : 0,
		});
	}
	return { orderedRequests, groups };
}

export function buildBatchJsonl(requests: readonly BatchRequestItem[], endpoint: string = DEFAULT_BATCH_ENDPOINT): string {
	const lines = requests.map((request) => {
		const body: Record<string, unknown> = {
			model: request.model,
			messages: [
				{ role: "system", content: request.systemPrompt },
				{ role: "user", content: request.userPrompt },
			],
		};
		if (request.temperature !== undefined) body.temperature = request.temperature;
		if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
		return JSON.stringify({ custom_id: request.customId, method: "POST", url: endpoint, body });
	});
	return `${lines.join("\n")}\n`;
}

interface RawBatchOutputLine {
	id?: string;
	custom_id?: string;
	error?: unknown;
	response?: {
		status_code?: number;
		request_id?: string;
		error?: unknown;
		body?: {
			choices?: Array<{ message?: { content?: string | null } }>;
			usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
			error?: { message?: string };
		};
	};
}

function errorMessageFrom(line: RawBatchOutputLine): string {
	if (typeof line.error === "string" && line.error.length > 0) return line.error;
	const bodyError = line.response?.body?.error?.message;
	if (typeof bodyError === "string" && bodyError.length > 0) return bodyError;
	if (line.response?.error !== undefined && line.response.error !== null) return String(line.response.error);
	return `HTTP ${line.response?.status_code ?? 0} from batch provider`;
}

export function parseBatchOutputJsonl(jsonlText: string, customIdToQitemId?: Record<string, string>): BatchJobItemResult[] {
	const results: BatchJobItemResult[] = [];
	for (const rawLine of jsonlText.split("\n")) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		const parsed = JSON.parse(line) as RawBatchOutputLine;
		const customId = parsed.custom_id ?? parsed.id ?? "unknown";
		const statusCode = parsed.response?.status_code ?? 0;
		const succeeded = statusCode >= 200 && statusCode < 300 && parsed.error === undefined;
		const usage = parsed.response?.body?.usage;
		results.push({
			qitemId: customIdToQitemId?.[customId] ?? customId,
			customId,
			status: succeeded ? "succeeded" : "failed",
			content: succeeded ? (parsed.response?.body?.choices?.[0]?.message?.content ?? null) : null,
			promptTokens: usage?.prompt_tokens ?? 0,
			completionTokens: usage?.completion_tokens ?? 0,
			totalTokens: usage?.total_tokens ?? 0,
			error: succeeded ? null : errorMessageFrom(parsed),
			batchDiscountApplied: true,
		});
	}
	return results;
}

export interface BatchCheckpointStore {
	save(checkpoint: BatchCheckpoint): Promise<void>;
	load(checkpointId: string): Promise<BatchCheckpoint | null>;
}

export class MemoryBatchCheckpointStore implements BatchCheckpointStore {
	private readonly checkpoints = new Map<string, BatchCheckpoint>();

	async save(checkpoint: BatchCheckpoint): Promise<void> {
		this.checkpoints.set(checkpoint.checkpointId, structuredClone(checkpoint));
	}

	async load(checkpointId: string): Promise<BatchCheckpoint | null> {
		const found = this.checkpoints.get(checkpointId);
		return found === undefined ? null : structuredClone(found);
	}
}

export class FileBatchCheckpointStore implements BatchCheckpointStore {
	constructor(private readonly dir: string) {}

	private filePath(checkpointId: string): string {
		const safe = checkpointId.replace(/[^a-zA-Z0-9._-]/g, "_");
		return join(this.dir, `${safe}.json`);
	}

	async save(checkpoint: BatchCheckpoint): Promise<void> {
		await mkdir(this.dir, { recursive: true });
		await writeFile(this.filePath(checkpoint.checkpointId), JSON.stringify(checkpoint, null, 2), "utf8");
	}

	async load(checkpointId: string): Promise<BatchCheckpoint | null> {
		try {
			const text = await readFile(this.filePath(checkpointId), "utf8");
			return JSON.parse(text) as BatchCheckpoint;
		} catch {
			return null;
		}
	}

	/** Every checkpoint stored in the dir, oldest file name first. Unreadable files and
	 *  non-checkpoint JSON (results files) are skipped. */
	async list(): Promise<BatchCheckpoint[]> {
		let names: string[];
		try {
			names = await readdir(this.dir);
		} catch {
			return [];
		}
		const checkpoints: BatchCheckpoint[] = [];
		for (const name of names.filter((n) => n.endsWith(".json") && !n.startsWith("results-")).sort()) {
			const checkpoint = await this.load(name.slice(0, -".json".length));
			if (checkpoint !== null && typeof checkpoint.checkpointId === "string" && CHECKPOINT_PHASES.has(checkpoint.phase)) {
				checkpoints.push(checkpoint);
			}
		}
		return checkpoints;
	}
}

export interface BatchApiExecutorConfig {
	baseUrl: string;
	apiKey: string;
	endpoint?: string;
	pollIntervalMs?: number;
	maxPollAttempts?: number;
	checkpointStore?: BatchCheckpointStore;
	fetchImpl?: typeof fetch;
}

interface UploadFileResponse {
	id: string;
	bytes?: number;
}

interface CreateBatchResponse {
	id: string;
	status: string;
	output_file_id?: string | null;
}

interface GetBatchResponse {
	id: string;
	status: string;
	output_file_id?: string | null;
	error_file_id?: string | null;
	request_counts?: { total: number; completed: number; failed: number };
}

/** How long an in-flight batch still owns its rows: the Batch API completion window. */
export const BATCH_IN_FLIGHT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The qitem ids an in-flight checkpoint (uploaded/submitted, younger than the completion
 *  window) still owns. Stale, completed or failed checkpoints own nothing: their rows go back
 *  to ordinary seat dispatch. */
export function batchInFlightQitems(checkpoints: readonly BatchCheckpoint[], now: Date): Map<string, { checkpointId: string; updatedAt: string }> {
	const out = new Map<string, { checkpointId: string; updatedAt: string }>();
	for (const checkpoint of checkpoints) {
		if (checkpoint.phase !== "uploaded" && checkpoint.phase !== "submitted") continue;
		const age = now.getTime() - Date.parse(checkpoint.updatedAt);
		if (Number.isNaN(age) || age > BATCH_IN_FLIGHT_MAX_AGE_MS) continue;
		for (const qitemId of new Set(Object.values(checkpoint.customIdToQitemId))) {
			if (!out.has(qitemId)) out.set(qitemId, { checkpointId: checkpoint.checkpointId, updatedAt: checkpoint.updatedAt });
		}
	}
	return out;
}

const TERMINAL_FAILURE_STATUSES = new Set(["failed", "expired", "cancelled"]);
const CHECKPOINT_PHASES = new Set<BatchCheckpointPhase>(["prepared", "uploaded", "submitted", "completed", "failed"]);

export class BatchApiExecutor {
	private readonly baseUrl: string;
	private readonly apiKey: string;
	readonly endpoint: string;
	private readonly pollIntervalMs: number;
	private readonly maxPollAttempts: number;
	private readonly checkpointStore: BatchCheckpointStore;
	private readonly fetchImpl: typeof fetch;

	constructor(config: BatchApiExecutorConfig) {
		this.baseUrl = config.baseUrl.replace(/\/+$/, "");
		this.apiKey = config.apiKey;
		this.endpoint = config.endpoint ?? DEFAULT_BATCH_ENDPOINT;
		this.pollIntervalMs = config.pollIntervalMs ?? 2_000;
		this.maxPollAttempts = config.maxPollAttempts ?? 120;
		this.checkpointStore = config.checkpointStore ?? new MemoryBatchCheckpointStore();
		this.fetchImpl = config.fetchImpl ?? fetch;
	}

	private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
		const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
			...init,
			headers: { authorization: `Bearer ${this.apiKey}`, ...(init?.headers ?? {}) },
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`Batch API ${init?.method ?? "GET"} ${path} failed: HTTP ${response.status} ${text}`);
		return JSON.parse(text) as T;
	}

	async uploadInputFile(jsonl: string): Promise<{ id: string; bytes: number }> {
		const form = new FormData();
		form.append("purpose", "batch");
		form.append("file", new Blob([jsonl], { type: "application/jsonl" }), "batch-input.jsonl");
		const response = await this.requestJson<UploadFileResponse>("/v1/files", { method: "POST", body: form });
		return { id: response.id, bytes: response.bytes ?? Buffer.byteLength(jsonl, "utf8") };
	}

	async createBatch(inputFileId: string, metadata?: Record<string, string>): Promise<{ id: string; status: string; output_file_id?: string | null }> {
		return this.requestJson<CreateBatchResponse>("/v1/batches", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				input_file_id: inputFileId,
				endpoint: this.endpoint,
				completion_window: "24h",
				metadata: metadata ?? {},
			}),
		});
	}

	async getBatch(batchId: string): Promise<{
		id: string;
		status: string;
		output_file_id?: string | null;
		error_file_id?: string | null;
		request_counts?: { total: number; completed: number; failed: number };
	}> {
		return this.requestJson<GetBatchResponse>(`/v1/batches/${encodeURIComponent(batchId)}`);
	}

	async downloadFileContent(fileId: string): Promise<string> {
		const response = await this.fetchImpl(`${this.baseUrl}/v1/files/${encodeURIComponent(fileId)}/content`, {
			headers: { authorization: `Bearer ${this.apiKey}` },
		});
		if (!response.ok) throw new Error(`Batch API file content download failed: HTTP ${response.status}`);
		return response.text();
	}

	private async sleep(): Promise<void> {
		await new Promise<void>((resolve) => setTimeout(resolve, this.pollIntervalMs));
	}

	private async pollUntilTerminal(batchId: string): Promise<{ batch: GetBatchResponse; polls: number }> {
		for (let attempt = 0; attempt < this.maxPollAttempts; attempt += 1) {
			const batch = await this.getBatch(batchId);
			if (batch.status === "completed") return { batch, polls: attempt + 1 };
			if (TERMINAL_FAILURE_STATUSES.has(batch.status)) {
				throw new BatchTerminalFailureError(batchId, batch.status);
			}
			await this.sleep();
		}
		throw new Error(`Batch ${batchId} did not complete within ${this.maxPollAttempts} polls`);
	}

	private async finishFromSubmitted(checkpoint: BatchCheckpoint): Promise<{ checkpoint: BatchCheckpoint; results: BatchJobItemResult[]; polls: number }> {
		if (checkpoint.batchId === undefined) throw new Error(`Checkpoint ${checkpoint.checkpointId} has no batchId to poll`);
		const { batch, polls } = await this.pollUntilTerminal(checkpoint.batchId);
		const outputFileId = batch.output_file_id;
		if (outputFileId === undefined || outputFileId === null) throw new Error(`Completed batch ${batch.id} has no output_file_id`);
		const outputJsonl = await this.downloadFileContent(outputFileId);
		const results = parseBatchOutputJsonl(outputJsonl, checkpoint.customIdToQitemId);
		const completed: BatchCheckpoint = {
			...checkpoint,
			phase: "completed",
			outputFileId,
			updatedAt: new Date().toISOString(),
			results,
		};
		await this.checkpointStore.save(completed);
		return { checkpoint: completed, results, polls };
	}

	async executeBatch(
		requests: readonly BatchRequestItem[],
		options?: { checkpointId?: string; metadata?: Record<string, string>; stopAfterPhase?: "uploaded" | "submitted" },
	): Promise<{ checkpoint: BatchCheckpoint; results: BatchJobItemResult[]; polls: number; prefixGroups: PrefixGroup[] }> {
		const checkpointId = options?.checkpointId ?? `batch-${randomUUID()}`;
		const { orderedRequests, groups } = groupBySharedPrefix(requests);
		const customIdToQitemId: Record<string, string> = {};
		for (const request of orderedRequests) customIdToQitemId[request.customId] = request.qitemId;

		let checkpoint: BatchCheckpoint = {
			checkpointId,
			phase: "prepared",
			updatedAt: new Date().toISOString(),
			endpoint: this.endpoint,
			customIdToQitemId,
		};
		await this.checkpointStore.save(checkpoint);

		const jsonl = buildBatchJsonl(orderedRequests, this.endpoint);
		const uploaded = await this.uploadInputFile(jsonl);
		checkpoint = { ...checkpoint, phase: "uploaded", inputFileId: uploaded.id, updatedAt: new Date().toISOString() };
		await this.checkpointStore.save(checkpoint);
		if (options?.stopAfterPhase === "uploaded") return { checkpoint, results: [], polls: 0, prefixGroups: groups };

		const batch = await this.createBatch(uploaded.id, options?.metadata);
		checkpoint = { ...checkpoint, phase: "submitted", batchId: batch.id, updatedAt: new Date().toISOString() };
		await this.checkpointStore.save(checkpoint);
		if (options?.stopAfterPhase === "submitted") return { checkpoint, results: [], polls: 0, prefixGroups: groups };

		const finished = await this.finishFromSubmitted(checkpoint);
		return { ...finished, prefixGroups: groups };
	}

	async resumeBatch(checkpointId: string): Promise<{ checkpoint: BatchCheckpoint; results: BatchJobItemResult[]; polls: number }> {
		const checkpoint = await this.checkpointStore.load(checkpointId);
		if (checkpoint === null) throw new Error(`No checkpoint found with id "${checkpointId}"`);
		if (checkpoint.phase === "completed") return { checkpoint, results: checkpoint.results ?? [], polls: 0 };
		if (checkpoint.phase === "failed") throw new Error(`Checkpoint ${checkpointId} is in failed state: ${checkpoint.error ?? "unknown"}`);
		if (checkpoint.phase === "submitted" && checkpoint.batchId !== undefined) return this.finishFromSubmitted(checkpoint);
		if (checkpoint.phase === "uploaded" && checkpoint.inputFileId !== undefined) {
			const batch = await this.createBatch(checkpoint.inputFileId);
			const submitted: BatchCheckpoint = { ...checkpoint, phase: "submitted", batchId: batch.id, updatedAt: new Date().toISOString() };
			await this.checkpointStore.save(submitted);
			return this.finishFromSubmitted(submitted);
		}
		throw new Error(`Checkpoint ${checkpointId} in phase "${checkpoint.phase}" is not resumable`);
	}
}
