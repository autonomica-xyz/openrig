/**
 * In-process OpenAI-compatible Batch API mock (node:http only, binds 127.0.0.1:0).
 * Implements POST /v1/files (multipart), POST /v1/batches, GET /v1/batches/:id
 * (validating -> in_progress -> completed transitions across polls) and
 * GET /v1/files/:id/content (realistic OpenAI Batch output JSONL).
 */

export interface MockBatchServerOptions {
	pollsBeforeComplete?: number;
}

export interface MockBatchServerStats {
	filesUploaded: number;
	batchesCreated: number;
	statusPolls: number;
	filesDownloaded: number;
}

interface MockStoredFile {
	id: string;
	purpose: string;
	bytes: number;
	content: string;
}

interface MockStoredBatch {
	id: string;
	inputFileId: string;
	status: string;
	pollCount: number;
	requestCount: number;
	failureCount: number;
	metadata: Record<string, string>;
}

interface ParsedInputLine {
	customId: string;
	model: string;
	systemPrompt: string;
	userPrompt: string;
}

function parseMultipartFileBody(body: Buffer, contentType: string): string {
	const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
	const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? "").trim();
	const delimiter = Buffer.from(`--${boundary}`);
	let cursor = body.indexOf(delimiter);
	while (cursor !== -1) {
		const next = body.indexOf(delimiter, cursor + delimiter.length);
		if (next === -1) break;
		const part = body.subarray(cursor + delimiter.length, next);
		const headerEnd = part.indexOf("\r\n\r\n");
		if (headerEnd !== -1) {
			const headers = part.subarray(0, headerEnd).toString("utf8");
			if (/name="file"/.test(headers)) {
				// Trailing \r\n before the next boundary belongs to the framing, not the file.
				return part.subarray(headerEnd + 4, part.length - 2).toString("utf8");
			}
		}
		cursor = next;
	}
	return "";
}

function parseInputJsonl(content: string): { lines: ParsedInputLine[]; failureCount: number } {
	const lines: ParsedInputLine[] = [];
	let failureCount = 0;
	for (const rawLine of content.split("\n")) {
		const trimmed = rawLine.trim();
		if (trimmed.length === 0) continue;
		const parsed = JSON.parse(trimmed) as {
			custom_id?: string;
			body?: { model?: string; messages?: Array<{ role: string; content: string }> };
		};
		const messages = parsed.body?.messages ?? [];
		const system = messages.find((message) => message.role === "system")?.content ?? "";
		const user = messages.find((message) => message.role === "user")?.content ?? "";
		if (user.includes("FAIL_MARKER")) failureCount += 1;
		lines.push({ customId: parsed.custom_id ?? "unknown", model: parsed.body?.model ?? "unknown", systemPrompt: system, userPrompt: user });
	}
	return { lines, failureCount };
}

function mockSuccessContent(line: ParsedInputLine, index: number): string {
	const systemTopic = line.systemPrompt.split(/[.\n]/)[0]?.trim() || "task";
	const userSlice = line.userPrompt.slice(0, 120).replace(/\s+/g, " ");
	return `[mock/${line.model}] ${systemTopic}: completed review pass #${index + 1} for request ${line.customId}. Input: "${userSlice}". Verdict: no blocking issues, 3 nits noted.`;
}

function buildOutputJsonl(lines: readonly ParsedInputLine[]): string {
	const outputLines = lines.map((line, index) => {
		if (line.userPrompt.includes("FAIL_MARKER")) {
			return JSON.stringify({
				id: `resp-${index + 1}`,
				custom_id: line.customId,
				response: {
					status_code: 500,
					request_id: `req-${index + 1}`,
					error: { message: "mock provider failure: upstream 500" },
					body: null,
				},
				error: "mock provider failure: upstream 500",
			});
		}
		const promptTokens = 48 + Math.floor((line.systemPrompt.length + line.userPrompt.length) / 4);
		const completionTokens = 64 + ((index * 37) % 128);
		return JSON.stringify({
			id: `resp-${index + 1}`,
			custom_id: line.customId,
			response: {
				status_code: 200,
				request_id: `req-${index + 1}`,
				body: {
					model: line.model,
					choices: [{ index: 0, message: { role: "assistant", content: mockSuccessContent(line, index) }, finish_reason: "stop" }],
					usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
				},
			},
		});
	});
	return `${outputLines.join("\n")}\n`;
}

export class MockBatchServer {
	private readonly options: MockBatchServerOptions;
	private readonly files = new Map<string, MockStoredFile>();
	private readonly batches = new Map<string, MockStoredBatch>();
	private readonly outputs = new Map<string, string>();
	private server: import("node:http").Server | null = null;
	private fileCounter = 0;
	private batchCounter = 0;
	readonly stats: MockBatchServerStats = { filesUploaded: 0, batchesCreated: 0, statusPolls: 0, filesDownloaded: 0 };

	constructor(options: MockBatchServerOptions = {}) {
		this.options = options;
	}

	private async handlePostFiles(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, body: Buffer): Promise<void> {
		const contentType = request.headers["content-type"] ?? "";
		const jsonl = parseMultipartFileBody(body, contentType);
		this.fileCounter += 1;
		const id = `file-${this.fileCounter}`;
		this.files.set(id, { id, purpose: "batch", bytes: Buffer.byteLength(jsonl, "utf8"), content: jsonl });
		this.stats.filesUploaded += 1;
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ id, object: "file", bytes: Buffer.byteLength(jsonl, "utf8"), purpose: "batch", filename: "batch-input.jsonl" }));
	}

	private async handlePostBatches(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, body: Buffer): Promise<void> {
		const payload = JSON.parse(body.toString("utf8")) as { input_file_id?: string; metadata?: Record<string, string> };
		const inputFile = this.files.get(payload.input_file_id ?? "");
		if (inputFile === undefined) {
			response.writeHead(404, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `unknown input_file_id ${payload.input_file_id}` } }));
			return;
		}
		this.batchCounter += 1;
		const { lines, failureCount } = parseInputJsonl(inputFile.content);
		const id = `batch-${this.batchCounter}`;
		this.batches.set(id, {
			id,
			inputFileId: inputFile.id,
			status: "validating",
			pollCount: 0,
			requestCount: lines.length,
			failureCount,
			metadata: payload.metadata ?? {},
		});
		this.stats.batchesCreated += 1;
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ id, object: "batch", status: "validating", endpoint: "/v1/chat/completions", metadata: payload.metadata ?? {} }));
	}

	private async handleGetBatch(batchId: string, response: import("node:http").ServerResponse): Promise<void> {
		const batch = this.batches.get(batchId);
		if (batch === undefined) {
			response.writeHead(404, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `unknown batch ${batchId}` } }));
			return;
		}
		batch.pollCount += 1;
		this.stats.statusPolls += 1;
		const pollsBeforeComplete = this.options.pollsBeforeComplete ?? 2;
		if (batch.pollCount === 1) batch.status = "validating";
		else if (batch.pollCount <= 1 + pollsBeforeComplete) batch.status = "in_progress";
		else batch.status = "completed";

		const base = { id: batch.id, object: "batch", endpoint: "/v1/chat/completions", metadata: batch.metadata };
		if (batch.status === "completed") {
			const { lines } = parseInputJsonl(this.files.get(batch.inputFileId)?.content ?? "");
			const outputFileId = `out-${batch.id}`;
			if (!this.outputs.has(outputFileId)) this.outputs.set(outputFileId, buildOutputJsonl(lines));
			const failed = batch.failureCount;
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					...base,
					status: "completed",
					output_file_id: outputFileId,
					error_file_id: failed > 0 ? `err-${batch.id}` : null,
					request_counts: { total: batch.requestCount, completed: batch.requestCount - failed, failed },
				}),
			);
			return;
		}
		const progressed = batch.status === "in_progress" ? Math.floor(batch.requestCount / 2) : 0;
		response.writeHead(200, { "content-type": "application/json" });
		response.end(
			JSON.stringify({
				...base,
				status: batch.status,
				output_file_id: null,
				error_file_id: null,
				request_counts: { total: batch.requestCount, completed: progressed, failed: 0 },
			}),
		);
	}

	private async handleGetFileContent(fileId: string, response: import("node:http").ServerResponse): Promise<void> {
		this.stats.filesDownloaded += 1;
		const stored = this.files.get(fileId);
		const content = stored !== undefined ? stored.content : (this.outputs.get(fileId) ?? "");
		if (stored === undefined && !this.outputs.has(fileId)) {
			response.writeHead(404, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `unknown file ${fileId}` } }));
			return;
		}
		response.writeHead(200, { "content-type": "application/jsonl" });
		response.end(content);
	}

	private async handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		const url = (request.url ?? "/").split("?")[0]!;
		try {
			if (request.method === "POST" && url === "/v1/files") return await this.handlePostFiles(request, response, body);
			if (request.method === "POST" && url === "/v1/batches") return await this.handlePostBatches(request, response, body);
			const batchMatch = /^\/v1\/batches\/([^/]+)$/.exec(url);
			if (request.method === "GET" && batchMatch !== null) return await this.handleGetBatch(decodeURIComponent(batchMatch[1]!), response);
			const fileMatch = /^\/v1\/files\/([^/]+)\/content$/.exec(url);
			if (request.method === "GET" && fileMatch !== null) return await this.handleGetFileContent(decodeURIComponent(fileMatch[1]!), response);
			response.writeHead(404, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `no mock route for ${request.method} ${url}` } }));
		} catch (error) {
			response.writeHead(500, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
		}
	}

	async start(): Promise<{ baseUrl: string; port: number }> {
		const { createServer } = await import("node:http");
		const server = createServer((request, response) => {
			void this.handle(request, response);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		this.server = server;
		const address = server.address();
		const port = typeof address === "object" && address !== null ? address.port : 0;
		return { baseUrl: `http://127.0.0.1:${port}`, port };
	}

	async close(): Promise<void> {
		const server = this.server;
		if (server === null) return;
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error === undefined ? resolve() : reject(error)));
		});
		this.server = null;
	}
}
