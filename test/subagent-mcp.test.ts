import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { it, type TestContext } from "node:test";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import type { JsonObject, NestedToolExecutionResult, TaskId } from "@earendil-works/pi-roam/v1/worker";
import type { Holding, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { type SubagentMcpAuditEntry, SubagentMcpBridge, type SubagentMcpHost } from "../provider/subagent-mcp.ts";
import type { AcpHttpMcpServer } from "../provider/widget-mcp.ts";
import { isSubagentsAllowedForConversation } from "../worker.ts";

const MODEL_TOOL = "pi__providers__model_provider__models";
const SUBAGENT_METHODS = ["spawn", "send", "answer", "update", "stop", "list"] as const;
const installed = (name: string) => `pi__subagents__tools__${name}`;
const allTools = new Set([...SUBAGENT_METHODS.map(installed), MODEL_TOOL]);

function success(structuredOutput: JsonObject): NestedToolExecutionResult {
	return {
		taskId: 1 as TaskId,
		isError: false,
		structuredOutput: structuredOutput as NestedToolExecutionResult["structuredOutput"],
		diagnostics: [],
	};
}

async function setup(
	t: TestContext,
	host: Partial<SubagentMcpHost> = {},
	options?: ConstructorParameters<typeof SubagentMcpBridge>[1],
) {
	const bridge = new SubagentMcpBridge(
		{
			allowedTools: async () => allTools,
			invokeTool: async (_conversation, tool, args) => success({ tool, args }),
			...host,
		},
		options,
	);
	t.after(() => bridge.close());
	return { bridge, descriptor: await bridge.ensureDescriptor("1") };
}

function headers(descriptor: AcpHttpMcpServer): Record<string, string> {
	return Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value]));
}

function post(descriptor: AcpHttpMcpServer, body: string | JsonObject, init?: RequestInit) {
	return fetch(descriptor.url, {
		method: "POST",
		headers: headers(descriptor),
		body: typeof body === "string" ? body : JSON.stringify(body),
		...init,
	});
}

async function rpc(descriptor: AcpHttpMcpServer, method: string, params?: JsonObject) {
	const response = await post(descriptor, {
		jsonrpc: "2.0",
		id: 1,
		method,
		...(params === undefined ? {} : { params }),
	});
	assert.equal(response.status, 200);
	return (await response.json()).result;
}

function call(descriptor: AcpHttpMcpServer, name: string, args: JsonObject) {
	return rpc(descriptor, "tools/call", { name, arguments: args });
}

it("binds to loopback, authenticates each conversation, checks method and path, caps bodies, and revokes tokens", async (t) => {
	const { bridge, descriptor } = await setup(t, {}, { maxBodyBytes: 256 });
	assert.equal(new URL(descriptor.url).hostname, "127.0.0.1");
	assert.match(descriptor.headers[0]!.value, /^Bearer [a-f0-9]{64}$/);
	assert.deepEqual(await bridge.ensureDescriptor("1"), descriptor);
	const other = await bridge.ensureDescriptor("2");
	assert.notDeepEqual(other.headers, descriptor.headers);
	const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
	assert.equal((await post(descriptor, ping, { headers: {} })).status, 401);
	assert.equal((await post(descriptor, ping, { headers: { Authorization: `Bearer ${"0".repeat(64)}` } })).status, 401);
	assert.equal((await fetch(descriptor.url, { headers: headers(descriptor) })).status, 405);
	assert.equal((await post({ ...descriptor, url: new URL("/other", descriptor.url).href }, ping)).status, 404);
	assert.equal((await post(descriptor, "x".repeat(257))).status, 413);

	const chunkedStatus = new Promise<number | undefined>((resolve, reject) => {
		const req = request(descriptor.url, { method: "POST", headers: headers(descriptor) }, (res) => {
			res.resume();
			resolve(res.statusCode);
		});
		req.on("error", reject);
		req.write("x".repeat(200));
		req.end("y".repeat(100));
	});
	assert.equal(await chunkedStatus, 413);

	const init = await rpc(descriptor, "initialize", { protocolVersion: "2025-11-25" });
	assert.deepEqual(init.serverInfo, { name: "pi-roam-subagents", version: "0.1.0" });
	assert.deepEqual(init.capabilities, { tools: {} });
	assert.equal((await post(descriptor, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
	assert.deepEqual(await rpc(descriptor, "ping"), {});

	bridge.revokeConversation("1");
	assert.equal((await post(descriptor, ping)).status, 401);
	assert.deepEqual(await rpc(other, "ping"), {});
	assert.notDeepEqual((await bridge.ensureDescriptor("1")).headers, descriptor.headers);
	await bridge.close();
	await assert.rejects(bridge.ensureDescriptor("1"), /closed/);
});

it("rechecks the callable tools for disabled, top-level, subagent, and empty-allowlist conversations", async (t) => {
	const topLevel = [...SUBAGENT_METHODS.map((name) => `roam_subagent_${name}`), "roam_list_models"];
	const subagent = ["roam_subagent_send", "roam_subagent_answer", "roam_subagent_list", "roam_list_models"];
	let allowed: ReadonlySet<string> | undefined;
	const checked: string[] = [];
	const { descriptor } = await setup(t, {
		allowedTools: async (id) => {
			checked.push(id);
			if (allowed === undefined) throw new Error("Harness unavailable");
			return allowed;
		},
	});
	const list = async () =>
		(await rpc(descriptor, "tools/list")).tools as {
			name: string;
			inputSchema: {
				properties: Record<
					string,
					{
						enum?: string[];
						additionalProperties?: boolean;
						anyOf?: { properties?: Record<string, { enum?: string[] }> }[];
					}
				>;
			};
			annotations: { readOnlyHint: boolean };
		}[];

	assert.deepEqual(await list(), []);
	assert.equal((await call(descriptor, "roam_list_models", {})).isError, true);

	allowed = allTools;
	const topTools = await list();
	assert.deepEqual(
		topTools.map(({ name }) => name),
		topLevel,
	);
	assert.deepEqual(
		topTools.filter(({ annotations }) => annotations.readOnlyHint).map(({ name }) => name),
		["roam_subagent_answer", "roam_subagent_list", "roam_list_models"],
	);
	const serializedTools = JSON.stringify(topTools);
	assert.equal(serializedTools.includes('"patternProperties"'), false);
	assert.equal(serializedTools.includes('"const"'), false);
	const spawnProps = topTools.find(({ name }) => name === "roam_subagent_spawn")!.inputSchema.properties;
	assert.deepEqual(spawnProps.context?.enum, ["fresh", "fork"]);
	assert.deepEqual(spawnProps.model?.anyOf?.[0]?.properties?.thinking?.enum, [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	assert.equal(spawnProps.schema?.additionalProperties, true);
	assert.equal(
		(await call(descriptor, "roam_subagent_spawn", { name: "worker", task: "Read the report." })).isError,
		undefined,
	);

	allowed = new Set([installed("send"), installed("answer"), installed("list"), MODEL_TOOL]);
	assert.deepEqual(
		(await list()).map(({ name }) => name),
		subagent,
	);
	assert.equal(
		(await call(descriptor, "roam_subagent_spawn", { name: "worker", task: "Read the report." })).isError,
		true,
	);
	assert.equal((await call(descriptor, "roam_list_models", {})).isError, undefined);

	allowed = new Set([installed("send"), installed("answer"), installed("list")]);
	assert.equal((await call(descriptor, "roam_list_models", {})).isError, true);
	allowed = new Set();
	assert.deepEqual(await list(), []);
	assert.equal((await call(descriptor, "roam_subagent_list", {})).isError, true);
	assert.deepEqual(checked, Array(10).fill("1"));
});

it("requires the nearest live subagent tools thing, its use grant, and a nonempty conversation allowlist", () => {
	const conversation = "1" as ConversationKey;
	const settings: SessionSettings = {
		known: true,
		ended: false,
		main: conversation,
		model: null,
		location: null,
		conversations: new Map([[conversation, { tools: null }]]),
	};
	const entry = (enabled: boolean, kind = "live", granted = ["use"]) => ({
		ref: { state: { value: { kind } }, granted: new Set(granted), enabled: { value: enabled } },
	});
	const holding = (...entries: ReturnType<typeof entry>[]) =>
		({ things: new Map([[SubagentToolsKind.name, entries]]) }) as unknown as Holding;
	const allowed = (held: Holding | undefined, current = settings) =>
		isSubagentsAllowedForConversation(current, held, conversation);
	assert.equal(allowed(holding(entry(true))), true);
	assert.equal(allowed(holding(entry(true), entry(false))), false);
	assert.equal(allowed(holding(entry(true), entry(true, "loading"))), false);
	assert.equal(allowed(holding(entry(true, "live", ["read"]))), false);
	assert.equal(allowed(undefined), false);
	assert.equal(allowed(holding(entry(true)), { ...settings, ended: true }), false);
	assert.equal(
		allowed(holding(entry(true)), { ...settings, conversations: new Map([[conversation, { tools: [] }]]) }),
		false,
	);
});

it("strictly validates arguments for all tools and forwards valid arguments unchanged", async (t) => {
	const received: string[] = [];
	const { descriptor } = await setup(t, {
		invokeTool: async (_, tool, args) => {
			received.push(tool);
			return success(args);
		},
	});
	const model = { provider: "worker-provider", model: "worker-model", thinking: "xhigh" };
	const valid: Record<string, JsonObject> = {
		roam_subagent_spawn: {
			name: "worker",
			task: "Read this.",
			model,
			context: "fork",
			location: { folder: "/repo", machine: "Test" },
			tools: [],
			once: true,
			schema: { type: "object", properties: { result: { type: "string" } } },
		},
		roam_subagent_send: { to: "main", message: "Ready", wait: false },
		roam_subagent_answer: { name: "worker" },
		roam_subagent_update: { name: "worker", model: null, location: null, tools: null },
		roam_subagent_stop: { name: "worker", archive: true },
		roam_subagent_list: { archived: true },
		roam_list_models: { query: "sonnet" },
	};
	for (const [name, args] of Object.entries(valid)) {
		assert.equal((await call(descriptor, name, args)).content[0].text, JSON.stringify(args, null, 2), name);
		const unexpected = await call(descriptor, name, { ...args, unexpected: true });
		assert.equal(unexpected.isError, true, name);
		assert.match(unexpected.content[0].text, /unexpected/i);
	}
	assert.deepEqual(received, [...allTools]);

	const spawn = { name: "worker", task: "Read this." };
	const invalid: [string, JsonObject, RegExp][] = [
		["roam_subagent_spawn", { name: "worker" }, /task/],
		["roam_subagent_spawn", { ...spawn, model: { ...model, thinking: "extreme" } }, /model|thinking/],
		["roam_subagent_spawn", { ...spawn, context: "unknown" }, /context/],
		["roam_subagent_spawn", { ...spawn, model: { ...model, extra: 1 } }, /model|extra/],
		["roam_subagent_spawn", { ...spawn, location: { folder: "relative" } }, /location/],
		["roam_subagent_spawn", { ...spawn, schema: [] }, /schema/],
		["roam_subagent_send", { to: "worker" }, /message/],
		["roam_subagent_answer", {}, /name/],
		["roam_subagent_update", { name: "worker", tools: [false] }, /tools/],
		["roam_subagent_stop", { name: "worker", archive: "true" }, /archive/],
		["roam_subagent_list", { archived: 1 }, /archived/],
		["roam_list_models", { query: ["neon"] }, /query/],
	];
	for (const [name, args, matches] of invalid) {
		const result = await call(descriptor, name, args);
		assert.equal(result.isError, true, name);
		assert.match(result.content[0].text, matches);
		assert.match(result.content[0].text, /inputSchema/);
	}
	assert.equal((await rpc(descriptor, "tools/call", { name: "roam_subagent_list", arguments: null })).isError, true);
	assert.equal(received.length, 7);
});

it("returns tool diagnostics as an MCP error and audits the call", async (t) => {
	const audit: SubagentMcpAuditEntry[] = [];
	const { descriptor } = await setup(
		t,
		{
			invokeTool: async () => ({
				taskId: 1 as TaskId,
				isError: true,
				diagnostics: [
					{ severity: "error", message: "Unknown subagent", code: "not_found" },
					{ severity: "info", message: "Use list to find active subagents." },
				],
			}),
		},
		{ onAudit: (entry) => audit.push(entry) },
	);
	const text = "Unknown subagent\nUse list to find active subagents.";
	assert.deepEqual(await call(descriptor, "roam_subagent_answer", { name: "missing" }), {
		isError: true,
		content: [{ type: "text", text }],
	});
	assert.deepEqual(audit, [
		{ at: audit[0]?.at, conversationId: "1", tool: "roam_subagent_answer", ok: false, error: text },
	]);
});

it(
	"cancels an in-flight call when the client disconnects after sending its complete body",
	{ timeout: 5_000 },
	async (t) => {
		const started = Promise.withResolvers<AbortSignal>();
		const cancelled = Promise.withResolvers<void>();
		const { descriptor } = await setup(t, {
			invokeTool: async (_, _tool, _args, signal) => {
				started.resolve(signal);
				await once(signal, "abort");
				cancelled.resolve();
				signal.throwIfAborted();
				throw new Error("Expected cancellation.");
			},
		});
		const req = request(descriptor.url, { method: "POST", headers: headers(descriptor) });
		req.on("error", () => {});
		req.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "roam_subagent_spawn",
					arguments: { name: "worker", task: "Read the report.", wait: true },
				},
			}),
		);
		const signal = await started.promise;
		assert.equal(signal.aborted, false);
		req.destroy();
		await cancelled.promise;
		assert.equal(signal.aborted, true);
	},
);
