// Zero-dependency authenticated loopback HTTP MCP server exposing strictly read-only
// Pi Roam widget tools (`roam_list_widgets`, `roam_read_widget`, `roam_read_widget_state`)
// to local `agy acp` sessions. Enforces per-conversation Bearer tokens, fail-closed
// allowlist checks, strict argument validation, and host-enforced Pi Roam ACLs.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

const MCP_PATH = "/mcp";
const SERVER_NAME = "pi-roam-widgets";
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

export interface AcpHttpMcpServer {
	readonly type: "http";
	readonly name: string;
	readonly url: string;
	readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export interface WidgetSummary {
	readonly id: string;
	readonly name: string;
	readonly newestVersion: number | null;
	readonly writtenAt: number | null;
	readonly canReadSource: boolean;
	readonly canReadState: boolean;
}

export interface WidgetSourceRead {
	readonly widget: string;
	readonly version: number;
	readonly writtenAt: number;
	readonly html: string;
}

export interface WidgetStateRead {
	readonly widget: string;
	readonly revision: number;
	readonly value: Record<string, unknown>;
}

export interface WidgetMcpAuditEntry {
	readonly at: number;
	readonly conversationId: string;
	readonly tool: string;
	readonly widgetId?: string;
	readonly ok: boolean;
	readonly error?: string;
}

export interface WidgetReadHost {
	isAllowed(conversationId: string): boolean;
	listWidgets(conversationId: string): Promise<readonly WidgetSummary[]>;
	readWidget(conversationId: string, widgetId: string, version?: number): Promise<WidgetSourceRead>;
	readWidgetState(conversationId: string, widgetId: string): Promise<WidgetStateRead>;
}

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

const READ_ONLY_WIDGET_TOOLS = [
	{
		name: "roam_list_widgets",
		description: "List live Pi Roam widgets currently accessible to this session. Strictly read-only.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
		annotations: READ_ONLY_ANNOTATIONS,
	},
	{
		name: "roam_read_widget",
		description:
			"Read the live HTML source of a permitted Pi Roam widget by ID. Strictly read-only and enforces Pi Roam permissions.",
		inputSchema: {
			type: "object",
			properties: {
				widget: {
					type: "string",
					minLength: 1,
					description: "Pi Roam widget ID",
				},
				version: {
					type: "integer",
					minimum: 1,
					description: "Optional version number; omit for newest",
				},
			},
			required: ["widget"],
			additionalProperties: false,
		},
		annotations: READ_ONLY_ANNOTATIONS,
	},
	{
		name: "roam_read_widget_state",
		description:
			"Read the live shared JSON state (pi.state) of a permitted Pi Roam widget by ID. Strictly read-only and enforces Pi Roam permissions.",
		inputSchema: {
			type: "object",
			properties: {
				widget: {
					type: "string",
					minLength: 1,
					description: "Pi Roam widget ID",
				},
			},
			required: ["widget"],
			additionalProperties: false,
		},
		annotations: READ_ONLY_ANNOTATIONS,
	},
] as const;

interface TokenEntry {
	readonly conversationId: string;
	readonly bearer: Buffer;
}

class BodyTooLargeError extends Error {
	constructor() {
		super("MCP request body exceeds maximum allowed size.");
	}
}

export class WidgetMcpBridge {
	readonly #host: WidgetReadHost;
	readonly #serverVersion: string;
	readonly #onAudit: ((entry: WidgetMcpAuditEntry) => void) | undefined;
	readonly #tokensByConv = new Map<string, string>();
	readonly #convByToken = new Map<string, TokenEntry>();
	#server: Server | undefined;
	#port: number | undefined;
	#starting: Promise<number> | undefined;
	#closed = false;

	constructor(
		host: WidgetReadHost,
		opts?: {
			readonly serverVersion?: string;
			readonly onAudit?: (entry: WidgetMcpAuditEntry) => void;
		},
	) {
		this.#host = host;
		this.#serverVersion = opts?.serverVersion ?? "0.1.0";
		this.#onAudit = opts?.onAudit;
	}

	async ensureDescriptor(conversationId: string): Promise<AcpHttpMcpServer> {
		if (this.#closed) {
			throw new Error("WidgetMcpBridge is closed.");
		}
		const port = await this.#ensureListening();
		let token = this.#tokensByConv.get(conversationId);
		if (token === undefined) {
			token = randomBytes(32).toString("hex");
			this.#tokensByConv.set(conversationId, token);
			this.#convByToken.set(token, {
				conversationId,
				bearer: Buffer.from(`Bearer ${token}`, "utf8"),
			});
		}
		return {
			type: "http",
			name: SERVER_NAME,
			url: `http://127.0.0.1:${port}${MCP_PATH}`,
			headers: [{ name: "Authorization", value: `Bearer ${token}` }],
		};
	}

	revokeConversation(conversationId: string): void {
		const token = this.#tokensByConv.get(conversationId);
		if (token === undefined) return;
		this.#tokensByConv.delete(conversationId);
		this.#convByToken.delete(token);
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#tokensByConv.clear();
		this.#convByToken.clear();
		const server = this.#server;
		this.#server = undefined;
		this.#port = undefined;
		this.#starting = undefined;
		if (!server) return;
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections?.();
		});
	}

	async #ensureListening(): Promise<number> {
		if (this.#port !== undefined && this.#server !== undefined) {
			return this.#port;
		}
		if (this.#starting !== undefined) {
			return this.#starting;
		}
		const start = new Promise<number>((resolve, reject) => {
			const server = createServer((req, res) => {
				void this.#handleHttp(req, res).catch(() => {
					if (!res.headersSent) {
						sendJson(res, 500, {
							jsonrpc: "2.0",
							id: null,
							error: { code: -32603, message: "Internal MCP bridge error" },
						});
					} else {
						res.end();
					}
				});
			});
			server.maxConnections = 32;
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.removeListener("error", reject);
				if (this.#closed) {
					server.closeAllConnections?.();
					server.close();
					reject(new Error("WidgetMcpBridge closed while starting."));
					return;
				}
				const address = server.address();
				if (!address || typeof address === "string") {
					server.close();
					reject(new Error("WidgetMcpBridge failed to bind loopback port."));
					return;
				}
				server.unref?.();
				this.#server = server;
				this.#port = address.port;
				resolve(address.port);
			});
		});
		this.#starting = start.finally(() => {
			this.#starting = undefined;
		});
		return this.#starting;
	}

	#authenticate(header: string | undefined): string | undefined {
		const actual = Buffer.from(header ?? "", "utf8");
		let matched: string | undefined;
		for (const entry of this.#convByToken.values()) {
			const sameLen = actual.byteLength === entry.bearer.byteLength;
			const equal = sameLen && timingSafeEqual(actual, entry.bearer);
			if (equal) {
				matched = entry.conversationId;
			}
		}
		return matched;
	}

	async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const rawUrl = req.url ?? "/";
		const pathOnly = rawUrl.split("?", 1)[0] ?? "/";
		if (pathOnly !== MCP_PATH) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not Found");
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405, { Allow: "POST", "content-type": "text/plain; charset=utf-8" }).end("Method Not Allowed");
			return;
		}
		const conversationId = this.#authenticate(req.headers.authorization);
		if (conversationId === undefined) {
			res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }).end("Unauthorized");
			return;
		}

		let rawBody: string;
		try {
			rawBody = await readBoundedBody(req, MAX_BODY_BYTES);
		} catch (error) {
			if (error instanceof BodyTooLargeError) {
				res.writeHead(413, { "content-type": "text/plain; charset=utf-8" }).end("Payload Too Large");
				return;
			}
			throw error;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			sendJson(res, 400, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
			return;
		}
		if (!isPlainObject(parsed)) {
			sendJson(res, 400, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
			return;
		}

		// JSON-RPC notifications have no `id` member (e.g. `notifications/initialized`).
		if (!Object.hasOwn(parsed, "id")) {
			res.writeHead(202).end();
			return;
		}

		const id = parsed.id ?? null;
		const method = typeof parsed.method === "string" ? parsed.method : "";
		const params = isPlainObject(parsed.params) ? parsed.params : {};

		if (method === "server/discover") {
			sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: "Method not found" },
			});
			return;
		}
		if (method === "initialize") {
			const protocolVersion =
				typeof params.protocolVersion === "string" && params.protocolVersion
					? params.protocolVersion
					: DEFAULT_PROTOCOL_VERSION;
			sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion,
					capabilities: { tools: {} },
					serverInfo: {
						name: SERVER_NAME,
						version: this.#serverVersion,
					},
				},
			});
			return;
		}
		if (method === "ping") {
			sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
			return;
		}
		if (method === "tools/list") {
			const allowed = this.#host.isAllowed(conversationId);
			sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				result: { tools: allowed ? READ_ONLY_WIDGET_TOOLS : [] },
			});
			return;
		}
		if (method === "tools/call") {
			const result = await this.#handleToolCall(conversationId, params);
			sendJson(res, 200, { jsonrpc: "2.0", id, result });
			return;
		}

		sendJson(res, 200, {
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: "Method not found" },
		});
	}

	async #handleToolCall(
		conversationId: string,
		params: Record<string, unknown>,
	): Promise<{
		readonly content: readonly { readonly type: "text"; readonly text: string }[];
		readonly isError?: boolean;
	}> {
		const toolName = typeof params.name === "string" ? params.name : "";
		if (!this.#host.isAllowed(conversationId)) {
			const message = "Widget read tools are not permitted in this conversation.";
			this.#audit({ conversationId, tool: toolName || "unknown", ok: false, error: message });
			return toolError(message);
		}

		const rawArgs = params.arguments === undefined ? {} : params.arguments;
		if (!isPlainObject(rawArgs)) {
			const message = "Tool arguments must be a JSON object.";
			this.#audit({ conversationId, tool: toolName || "unknown", ok: false, error: message });
			return toolError(message);
		}

		if (toolName === "roam_list_widgets") {
			const extra = Object.keys(rawArgs);
			if (extra.length > 0) {
				const message = `Unexpected arguments for roam_list_widgets: ${extra.join(", ")}`;
				this.#audit({ conversationId, tool: toolName, ok: false, error: message });
				return toolError(message);
			}
			try {
				const widgets = await this.#host.listWidgets(conversationId);
				this.#audit({ conversationId, tool: toolName, ok: true });
				return { content: [{ type: "text", text: JSON.stringify({ widgets }, null, 2) }] };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#audit({ conversationId, tool: toolName, ok: false, error: message });
				return toolError(message);
			}
		}

		if (toolName === "roam_read_widget") {
			const expected = ' Expected arguments: {"widget": string, "version"?: positive integer}.';
			const extra = Object.keys(rawArgs).filter((k) => k !== "widget" && k !== "version");
			if (extra.length > 0) {
				const message = `Unexpected arguments for roam_read_widget: ${extra.join(", ")}.${expected}`;
				this.#audit({ conversationId, tool: toolName, ok: false, error: message });
				return toolError(message);
			}
			const widgetId = readWidgetId(rawArgs.widget);
			if (widgetId === undefined) {
				const message = `Argument 'widget' must be a non-empty string.${expected}`;
				this.#audit({ conversationId, tool: toolName, ok: false, error: message });
				return toolError(message);
			}
			let version: number | undefined;
			if (rawArgs.version !== undefined) {
				if (typeof rawArgs.version !== "number" || !Number.isSafeInteger(rawArgs.version) || rawArgs.version < 1) {
					const message = `Argument 'version' must be a positive integer.${expected}`;
					this.#audit({ conversationId, tool: toolName, widgetId, ok: false, error: message });
					return toolError(message);
				}
				version = rawArgs.version;
			}
			try {
				const read = await this.#host.readWidget(conversationId, widgetId, version);
				this.#audit({ conversationId, tool: toolName, widgetId, ok: true });
				return { content: [{ type: "text", text: JSON.stringify(read, null, 2) }] };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#audit({ conversationId, tool: toolName, widgetId, ok: false, error: message });
				return toolError(message);
			}
		}

		if (toolName === "roam_read_widget_state") {
			const expected = ' Expected arguments: {"widget": string}.';
			const extra = Object.keys(rawArgs).filter((k) => k !== "widget");
			if (extra.length > 0) {
				const message = `Unexpected arguments for roam_read_widget_state: ${extra.join(", ")}.${expected}`;
				this.#audit({ conversationId, tool: toolName, ok: false, error: message });
				return toolError(message);
			}
			const widgetId = readWidgetId(rawArgs.widget);
			if (widgetId === undefined) {
				const message = `Argument 'widget' must be a non-empty string.${expected}`;
				this.#audit({ conversationId, tool: toolName, ok: false, error: message });
				return toolError(message);
			}
			try {
				const state = await this.#host.readWidgetState(conversationId, widgetId);
				this.#audit({ conversationId, tool: toolName, widgetId, ok: true });
				return { content: [{ type: "text", text: JSON.stringify(state, null, 2) }] };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#audit({ conversationId, tool: toolName, widgetId, ok: false, error: message });
				return toolError(message);
			}
		}

		const message = `Unknown read-only widget tool: ${toolName}`;
		this.#audit({ conversationId, tool: toolName || "unknown", ok: false, error: message });
		return toolError(message);
	}

	#audit(entry: Omit<WidgetMcpAuditEntry, "at">): void {
		this.#onAudit?.({ at: Date.now(), ...entry });
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWidgetId(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function toolError(text: string): {
	readonly content: readonly { readonly type: "text"; readonly text: string }[];
	readonly isError: true;
} {
	return { content: [{ type: "text", text }], isError: true };
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	res.writeHead(statusCode, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(body.byteLength),
	});
	res.end(body);
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		total += buf.byteLength;
		if (total > maxBytes) {
			throw new BodyTooLargeError();
		}
		chunks.push(buf);
	}
	return chunks.length === 1 ? chunks[0]!.toString("utf8") : Buffer.concat(chunks).toString("utf8");
}
