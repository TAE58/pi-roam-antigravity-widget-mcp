import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
	unknown as anyValue,
	bool,
	checkValue,
	described,
	map,
	nul,
	obj,
	oneOf,
	opt,
	type Schema,
	str,
	TypedPath,
	union,
} from "@earendil-works/pi-roam/v1";
import { ModelChoice, ToolsAllowlist } from "@earendil-works/pi-roam/v1/harness";
import type { JsonObject, JsonValue, NestedToolExecutionResult } from "@earendil-works/pi-roam/v1/worker";
import type { AcpHttpMcpServer } from "./widget-mcp.ts";

const MCP_PATH = "/mcp";
const SERVER_NAME = "pi-roam-subagents";
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

export interface SubagentMcpHost {
	allowedTools(conversationId: string, signal: AbortSignal): Promise<ReadonlySet<string>>;
	invokeTool(
		conversationId: string,
		tool: string,
		args: JsonObject,
		signal: AbortSignal,
	): Promise<NestedToolExecutionResult>;
}

export interface SubagentMcpAuditEntry {
	readonly at: number;
	readonly conversationId: string;
	readonly tool: string;
	readonly ok: boolean;
	readonly error?: string;
}

const name = str({ min: 1, max: 200 });
const model = opt(
	described(
		union([ModelChoice, nul()]),
		"Pi Roam model choice from roam_list_models. Null uses the main agent's model.",
	),
);
const location = opt(
	described(
		union([obj({ folder: TypedPath, machine: opt(name) }), nul()]),
		"Full folder path and optional machine ID or name. Null uses the main agent's location.",
	),
);
const tools = opt(
	described(
		union([ToolsAllowlist, nul()]),
		"Pi Roam tool or code-mode namespace allowlist from roam_subagent_list. Null inherits the caller's tools. [] allows none.",
	),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toMcpJsonSchema(value: unknown): unknown {
	if (!isPlainRecord(value)) return value;
	const description = typeof value.description === "string" ? { description: value.description } : {};
	const patternProps = value.patternProperties;
	if (
		isPlainRecord(patternProps) &&
		Object.keys(patternProps).length === 1 &&
		isPlainRecord(patternProps["^.*$"]) &&
		Object.keys(patternProps["^.*$"]).length === 0
	) {
		return { type: "object", additionalProperties: true, ...description };
	}
	const anyOf = value.anyOf;
	if (
		Array.isArray(anyOf) &&
		anyOf.length > 0 &&
		anyOf.every(
			(branch) =>
				isPlainRecord(branch) &&
				branch.type === "string" &&
				typeof branch.const === "string" &&
				Object.keys(branch).length === 2,
		)
	) {
		return { type: "string", enum: anyOf.map((branch) => (branch as { const: string }).const), ...description };
	}
	const out: Record<string, unknown> = { ...value };
	if (isPlainRecord(value.properties)) {
		out.properties = Object.fromEntries(
			Object.entries(value.properties).map(([key, prop]) => [key, toMcpJsonSchema(prop)]),
		);
	}
	if (value.items !== undefined) out.items = toMcpJsonSchema(value.items);
	if (Array.isArray(value.anyOf)) out.anyOf = value.anyOf.map(toMcpJsonSchema);
	if (Array.isArray(value.oneOf)) out.oneOf = value.oneOf.map(toMcpJsonSchema);
	return out;
}

function tool(
	name: string,
	installedName: string,
	description: string,
	inputSchema: Schema,
	readOnlyHint = false,
	destructiveHint = false,
) {
	return {
		installedName,
		validationSchema: inputSchema,
		definition: {
			name,
			description,
			inputSchema: toMcpJsonSchema(inputSchema),
			annotations: { readOnlyHint, destructiveHint, idempotentHint: readOnlyHint, openWorldHint: false },
		},
	};
}

const TOOLS = [
	tool(
		"roam_subagent_spawn",
		"pi__subagents__tools__spawn",
		"Start a Pi Roam subagent. Without wait, its answer arrives later as a message. Set wait to receive its answer in this call, or once to wait and archive it after.",
		obj({
			name,
			task: str({ min: 1 }),
			context: opt(
				described(
					oneOf("fresh", "fork"),
					"Start with only the task (fresh), or include prior conversation (fork).",
				),
			),
			model,
			location,
			tools,
			wait: opt(bool()),
			once: opt(bool()),
			schema: opt(described(map(anyValue()), "JSON Schema for a structured reply. Requires wait or once.")),
		}),
	),
	tool(
		"roam_subagent_send",
		"pi__subagents__tools__send",
		"Message a Pi Roam subagent by name or address the main agent as main. Set wait to receive its answer in this call.",
		obj({ to: name, message: str({ min: 1 }), wait: opt(bool()) }),
	),
	tool(
		"roam_subagent_answer",
		"pi__subagents__tools__answer",
		"Read the subagent's latest answer and state immediately.",
		obj({ name }),
		true,
	),
	tool(
		"roam_subagent_update",
		"pi__subagents__tools__update",
		"Update a subagent's model, location or tools. Omit any field you want to keep.",
		obj({ name, model, location, tools }),
	),
	tool(
		"roam_subagent_stop",
		"pi__subagents__tools__stop",
		"Stop a subagent's work. Set archive to also archive it.",
		obj({ name, archive: opt(bool()) }),
		false,
		true,
	),
	tool(
		"roam_subagent_list",
		"pi__subagents__tools__list",
		"List the session's subagents and, for the main agent, the tools it can give them.",
		obj({ archived: opt(bool()) }),
		true,
	),
	tool(
		"roam_list_models",
		"pi__providers__model_provider__models",
		"List models available to this Pi Roam session. Each row has a provider ID and models with model IDs and thinkingLevels. Choose a provider, model and supported thinking level for roam_subagent_spawn or roam_subagent_update.",
		obj({ query: opt(described(str({ max: 200 }), "Filter by provider and model name. Each word is a prefix.")) }),
		true,
	),
];

interface TokenEntry {
	readonly bearer: Buffer;
	readonly revoked: AbortController;
}

interface Listener {
	readonly server: Server;
	readonly port: number;
}

export class SubagentMcpBridge {
	readonly #tokens = new Map<string, TokenEntry>();
	readonly #host: SubagentMcpHost;
	readonly #serverVersion: string;
	readonly #maxBodyBytes: number;
	readonly #onAudit: ((entry: SubagentMcpAuditEntry) => void) | undefined;
	#listener: Promise<Listener> | undefined;
	#closed = false;

	constructor(
		host: SubagentMcpHost,
		opts?: {
			readonly serverVersion?: string;
			readonly maxBodyBytes?: number;
			readonly onAudit?: (entry: SubagentMcpAuditEntry) => void;
		},
	) {
		this.#host = host;
		this.#serverVersion = opts?.serverVersion ?? "0.1.0";
		this.#maxBodyBytes = opts?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		this.#onAudit = opts?.onAudit;
	}

	async ensureDescriptor(conversationId: string): Promise<AcpHttpMcpServer> {
		if (this.#closed) throw new Error("SubagentMcpBridge is closed.");
		this.#listener ??= this.#listen().catch((error) => {
			this.#listener = undefined;
			throw error;
		});
		const { port } = await this.#listener;
		if (this.#closed) throw new Error("SubagentMcpBridge is closed.");
		let entry = this.#tokens.get(conversationId);
		if (entry === undefined) {
			entry = {
				bearer: Buffer.from(`Bearer ${randomBytes(32).toString("hex")}`, "utf8"),
				revoked: new AbortController(),
			};
			this.#tokens.set(conversationId, entry);
		}
		return {
			type: "http",
			name: SERVER_NAME,
			url: `http://127.0.0.1:${port}${MCP_PATH}`,
			headers: [{ name: "Authorization", value: entry.bearer.toString("utf8") }],
		};
	}

	revokeConversation(conversationId: string): void {
		const entry = this.#tokens.get(conversationId);
		this.#tokens.delete(conversationId);
		entry?.revoked.abort();
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const conversationId of this.#tokens.keys()) this.revokeConversation(conversationId);
		const listener = await this.#listener?.catch(() => undefined);
		if (listener === undefined) return;
		await new Promise<void>((resolve) => {
			listener.server.close(() => resolve());
			listener.server.closeAllConnections();
		});
	}

	async #listen(): Promise<Listener> {
		const server = createServer((req, res) => {
			void this.#handleHttp(req, res).catch(() => {
				if (res.destroyed) return;
				if (res.headersSent) {
					res.end();
				} else {
					sendJson(res, 500, {
						jsonrpc: "2.0",
						id: null,
						error: { code: -32603, message: "Internal MCP bridge error" },
					});
				}
			});
		});
		server.maxConnections = 32;
		server.requestTimeout = 0;
		server.headersTimeout = 60_000;
		const listening = once(server, "listening");
		server.listen(0, "127.0.0.1");
		await listening;
		const address = server.address();
		if (address === null || typeof address === "string") {
			server.close();
			throw new Error("SubagentMcpBridge failed to bind a loopback port.");
		}
		server.unref();
		return { server, port: address.port };
	}

	#authenticate(header: string | undefined): [string, TokenEntry] | undefined {
		const actual = Buffer.from(header ?? "", "utf8");
		let matched: [string, TokenEntry] | undefined;
		for (const [id, entry] of this.#tokens) {
			if (entry.bearer.byteLength === actual.byteLength && timingSafeEqual(entry.bearer, actual))
				matched = [id, entry];
		}
		return matched;
	}

	async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.url?.split("?", 1)[0] !== MCP_PATH) {
			res.writeHead(404).end("Not Found");
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
			return;
		}
		const authenticated = this.#authenticate(req.headers.authorization);
		if (authenticated === undefined) {
			res.writeHead(401).end("Unauthorized");
			return;
		}
		const [conversationId, entry] = authenticated;
		const disconnected = new AbortController();
		req.once("close", () => {
			if (!req.complete) disconnected.abort();
		});
		res.once("close", () => {
			if (!res.writableEnded) disconnected.abort();
		});
		const signal = AbortSignal.any([disconnected.signal, entry.revoked.signal]);

		const body = await readBoundedBody(req, this.#maxBodyBytes);
		if (body === undefined) {
			res.writeHead(413, { Connection: "close" }).end("Payload Too Large");
			return;
		}

		let parsed: JsonValue;
		try {
			parsed = JSON.parse(body);
		} catch {
			sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
			return;
		}
		if (!isObject(parsed)) {
			sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
			return;
		}
		if (!Object.hasOwn(parsed, "id")) {
			res.writeHead(202).end();
			return;
		}

		const id = parsed.id ?? null;
		const params = isObject(parsed.params) ? parsed.params : {};
		const reply = (result: unknown) => sendJson(res, 200, { jsonrpc: "2.0", id, result });
		switch (parsed.method) {
			case "initialize":
				reply({
					protocolVersion:
						typeof params.protocolVersion === "string" && params.protocolVersion
							? params.protocolVersion
							: DEFAULT_PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: SERVER_NAME, version: this.#serverVersion },
				});
				return;
			case "ping":
				reply({});
				return;
			case "tools/list":
			case "tools/call": {
				if (signal.aborted) {
					if (entry.revoked.signal.aborted && !res.destroyed) res.writeHead(401).end("Unauthorized");
					return;
				}
				const allowed = await this.#host.allowedTools(conversationId, signal).catch(() => new Set<string>());
				if (signal.aborted) {
					if (entry.revoked.signal.aborted && !res.destroyed) res.writeHead(401).end("Unauthorized");
					return;
				}
				if (parsed.method === "tools/list") {
					reply({
						tools: TOOLS.filter(({ installedName }) => allowed.has(installedName)).map(
							({ definition }) => definition,
						),
					});
				} else {
					reply(await this.#callTool(conversationId, allowed, params, signal));
				}
				return;
			}
			default:
				sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
		}
	}

	async #callTool(conversationId: string, allowed: ReadonlySet<string>, params: JsonObject, signal: AbortSignal) {
		const name = typeof params.name === "string" ? params.name : "";
		const audit = (ok: boolean, error?: string) => {
			this.#onAudit?.({ at: Date.now(), conversationId, tool: name, ok, ...(error === undefined ? {} : { error }) });
		};
		const fail = (text: string) => {
			audit(false, text);
			return { isError: true, content: [{ type: "text", text }] };
		};
		const tool = TOOLS.find(({ definition }) => definition.name === name);
		if (tool === undefined || !allowed.has(tool.installedName)) {
			return fail("This MCP tool is unavailable in this conversation.");
		}
		const args = Object.hasOwn(params, "arguments") ? params.arguments : {};
		const invalid = checkValue(tool.validationSchema, args);
		if (invalid !== undefined)
			return fail(`Invalid arguments for ${name} at ${invalid}. See its tools/list inputSchema.`);

		let result: NestedToolExecutionResult;
		try {
			signal.throwIfAborted();
			result = await this.#host.invokeTool(conversationId, tool.installedName, args as JsonObject, signal);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		if (result.isError) {
			return fail(result.diagnostics.map(({ message }) => message).join("\n") || `Tool ${name} failed.`);
		}
		audit(true);
		return { content: [{ type: "text", text: JSON.stringify(result.structuredOutput, null, 2) ?? "" }] };
	}
}

function isObject(value: JsonValue | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
	if (res.destroyed) return;
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	res.writeHead(statusCode, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(body.byteLength),
	});
	res.end(body);
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string | undefined> {
	if (Number(req.headers["content-length"]) > maxBytes) return undefined;
	const chunks: Buffer[] = [];
	let total = 0;
	// Leave the socket available to send a 413 if a chunked body crosses the limit.
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		total += buffer.byteLength;
		if (total > maxBytes) return undefined;
		chunks.push(buffer);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}
