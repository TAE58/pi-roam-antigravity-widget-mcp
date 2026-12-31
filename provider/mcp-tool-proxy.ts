import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
	defineTask,
	type JsonObject,
	NestedCallDoc,
	type NestedToolExecutionResult,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";

type ProxyInput = { readonly tool: string; readonly args: JsonObject };
type ProxyCheckpoint = { phase: "run" } | { phase: "collect"; childId: TaskId };

// A nested ToolTask uses the conversation's installed code-mode tools, including their normal hooks and permissions.
export const McpToolProxyTask = defineTask<ProxyInput, ProxyCheckpoint, NestedToolExecutionResult>({
	name: "antigravity.acp.mcp-tool-proxy",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: (task, runtime, context) =>
			runtime.commit(async (tx) => {
				const parentCallId = `mcp:${runtime.taskId}`;
				const childId = await tx.createTask(
					ToolTask,
					{
						kind: "nested",
						parent: runtime.taskId,
						parentCallId,
						key: "call",
						call: {
							type: "toolCall",
							id: `${parentCallId}/call`,
							name: task.input.tool,
							arguments: task.input.args,
						},
						progress: false,
					},
					{ ownership: { kind: "task", taskId: runtime.taskId }, abandonOnRestart: true },
				);
				const state = await tx.doc(NestedCallDoc, runtime.taskId, "call", null);
				state.kind = "nested";
				state.taskId = childId;
				return {
					status: "waiting",
					on: [childId],
					policy: "allSettled",
					checkpoint: { phase: "collect", childId },
				};
			}, context),
		collect: async (task, runtime, context) => {
			const result = (await runtime.snapshot(NestedCallDoc, runtime.taskId, "call", context))?.result;
			if (result !== undefined) {
				return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
			}
			const child = await runtime.getTask(task.state.checkpoint.childId, context);
			const outcome = child?.state.status === "terminal" ? child.state.outcome : undefined;
			const message = outcome?.error?.message ?? outcome?.reason ?? `Tool ${task.input.tool} returned no result.`;
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
				context,
			);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

export async function invokeCallableTool(
	harness: OpenHarness,
	convKey: ConversationKey,
	tool: string,
	args: JsonObject,
	signal?: AbortSignal,
): Promise<NestedToolExecutionResult> {
	const { durable } = harness;
	const waitContext = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
	// Get the committed task ID even if the client disconnects during creation so we can still abort the task.
	const taskId = await durable.commit((tx) => {
		signal?.throwIfAborted();
		return tx.createTask(
			McpToolProxyTask,
			{ tool, args },
			{
				ownership: { kind: "conversation" },
				conversationId: conversationId(convKey),
				background: true,
				abandonOnRestart: true,
			},
		);
	}, BACKGROUND_CONTEXT);
	try {
		signal?.throwIfAborted();
		const { state } = await durable.waitForTask(taskId, waitContext);
		const { outcome } = state;
		if (outcome.status !== "completed") {
			throw new Error(outcome.error?.message ?? outcome.reason ?? `Tool ${tool} was ${outcome.status}.`);
		}
		return outcome.result;
	} catch (error) {
		if (signal?.aborted) await durable.abortTask(taskId, BACKGROUND_CONTEXT);
		throw error;
	}
}

export async function getCallableToolNames(
	harness: OpenHarness,
	convKey: ConversationKey,
	context: Context,
): Promise<ReadonlySet<string>> {
	const conversation = await harness.durable.conversation(conversationId(convKey), context);
	const agent = await conversation?.agent(context);
	return new Set(agent?.callable.map((tool) => tool.name));
}
