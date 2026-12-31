import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { unknown as anyValue, BACKGROUND_CONTEXT as context, map, obj, untilAborted } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	createModels,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	type JsonObject,
	MemoryStorage,
	type NestedToolExecutionResult,
	type TaskId,
	type ToolExecutionApi,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { getCallableToolNames, invokeCallableTool, McpToolProxyTask } from "../provider/mcp-tool-proxy.ts";

const subagentTools = ["spawn", "send", "answer", "update", "stop", "list"].map(
	(name) => `pi__subagents__tools__${name}`,
);
const modelTool = "pi__providers__model_provider__models";

async function openHarness(t: TestContext, tools: NonNullable<ReturnType<typeof defineExtension>["tools"]>) {
	const registry = createRegistry();
	registry.install(defineExtension({ name: "test.mcp-proxy", tasks: [McpToolProxyTask], tools }));
	const durable = await Harness.open(new MemoryStorage(), { registry, models: createModels() }, context);
	t.after(() => durable.close(context));
	return { durable } as OpenHarness;
}

it("executes the installed callable tools through a nested Durable task and returns their stored results", async (t) => {
	const seen: { name: string; arguments: JsonObject; caller: ToolExecutionApi["caller"] }[] = [];
	const callable = [...subagentTools, modelTool];
	const harness = await openHarness(t, [
		...callable.map((name) =>
			defineTool({
				name,
				description: "Mock callable code-mode tool",
				callers: ["tools"],
				parameters: map(anyValue()),
				structuredOutputSchema: map(anyValue()),
				execute: async (args, api) => {
					seen.push({ name, arguments: args as JsonObject, caller: api.caller });
					return { structuredOutput: { name, args } as NestedToolExecutionResult["structuredOutput"] };
				},
			}),
		),
		defineTool({
			name: "model-only",
			description: "Mock direct tool",
			callers: ["model"],
			parameters: obj({}),
			execute: async () => {
				assert.fail("Nested calls must not reach model-only tools.");
			},
		}),
	]);
	const conv = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
	const key = conversationKey(conv.id);
	assert.deepEqual(await getCallableToolNames(harness, key, context), new Set(callable));

	const args = { sample: "argument" };
	for (const name of callable) {
		const result = await invokeCallableTool(harness, key, name, args);
		assert.equal(result.isError, false);
		assert.equal(result.structured, true);
		assert.deepEqual(result.structuredOutput, { name, args });
		const child = await harness.durable.getTask(result.taskId, context);
		assert.equal(child?.kind, "pi.tool");
		assert.equal(child?.conversationId, conv.id);
		assert.equal(child?.state.outcome?.status, "completed");
		assert.ok(child?.owner);
	}
	assert.deepEqual(
		seen,
		callable.map((name) => ({ name, arguments: args, caller: "tools" })),
	);

	const denied = await invokeCallableTool(harness, key, "model-only", {});
	assert.equal(denied.isError, true);
	assert.equal(denied.diagnostics[0]?.code, "tool_unavailable");
});

it(
	"aborts the Durable proxy and its nested ToolTask when the invocation signal aborts",
	{ timeout: 5_000 },
	async (t) => {
		const started = Promise.withResolvers<TaskId>();
		const cancelled = Promise.withResolvers<void>();
		const harness = await openHarness(t, [
			defineTool({
				name: subagentTools[0]!,
				description: "Mock long-running spawn",
				callers: ["tools"],
				parameters: obj({}),
				execute: async (_args, api, callContext) => {
					started.resolve(api.taskId);
					await untilAborted(callContext);
					cancelled.resolve();
					callContext.abortSignal?.throwIfAborted();
					return {};
				},
			}),
		]);
		const conv = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
		const controller = new AbortController();
		const pending = invokeCallableTool(harness, conversationKey(conv.id), subagentTools[0]!, {}, controller.signal);
		const childId = await started.promise;
		const child = await harness.durable.getTask(childId, context);
		assert.ok(child?.owner);
		const parentId = child.owner;

		const rejected = assert.rejects(pending, { name: "AbortError" });
		controller.abort();
		await rejected;
		await cancelled.promise;
		const receipts = await Promise.all([childId, parentId].map((id) => harness.durable.waitForTask(id, context)));
		assert.deepEqual(
			receipts.map(({ state }) => state.outcome.status),
			["aborted", "aborted"],
		);
	},
);
