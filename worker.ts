// Worker facet for `antigravity.acp`:
// Native Pi Roam Chat Provider (`ModelProviderCode` + `thingHarness` + `antigravity_acp_step` display tool).
// Lets Antigravity models run directly inside Pi Roam's native Session UI over persistent `agy acp` processes.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	agentKind,
	BACKGROUND_CONTEXT,
	checkValue,
	contribute,
	defineFacet,
	type FacetHost,
	type FacetSelf,
	obj,
	type PiRoamPrincipal,
	type Provider,
	type Reference,
	type RequestId,
	str,
	type ThingId,
	untilAborted,
	type WorkspaceId,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { type WidgetEdit, type WidgetId, WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import {
	defineExtension,
	GenerationTask,
	hook,
	type Message,
	RequestSettled,
	raiseAsAgents,
	WorkerBusy,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, type MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	againWhen,
	defineTool,
	getThingWith,
	HarnessPlugins,
	HeldThings,
	type Holding,
	makeAsAgents,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	Shows,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import {
	ACP_LAUNCH_ENV,
	AntigravityConfigKind,
	AntigravityPermissionRequest,
	type DeviceLaunchEntry,
	LaunchPayload,
	STEP_TOOL_NAME,
	StepArgs,
} from "./contract.ts";
import { PLUGIN_VERSION } from "./plugin.ts";
import { type AcpMcpServer, BridgeChat, type BridgePipe, type BridgeStep } from "./provider/bridge-chat.ts";
import { getCallableToolNames, invokeCallableTool, McpToolProxyTask } from "./provider/mcp-tool-proxy.ts";
import { streamAcpResponse } from "./provider/stream-response.ts";
import { SubagentMcpBridge } from "./provider/subagent-mcp.ts";
import { WidgetMcpBridge, type WidgetSummary } from "./provider/widget-mcp.ts";

const CONV_MARKER = "\u0001antigravity.acp.conv:";
const IDLE_EVICT_MS = 10 * 60_000;
const STEP_OUTPUT_MAX = 40_000;
const WIDGET_KIND_AGENT_NAME = agentKind(WidgetKind.name);
const WIDGET_OP_TIMEOUT_MS = 30_000;

export function isWidgetsAllowedForConversation(
	settings: SessionSettings | null | undefined,
	conversationId: string,
): boolean {
	if (settings?.known !== true || settings.ended) return false;
	const conv = settings.conversations.get(conversationId as ConversationKey);
	if (Array.isArray(conv?.tools)) {
		return conv.tools.includes(WIDGET_KIND_AGENT_NAME);
	}
	return true;
}

export function isSubagentsAllowedForConversation(
	settings: SessionSettings | null | undefined,
	held: Holding | null | undefined,
	conversationId: string,
): boolean {
	if (settings?.known !== true || settings.ended) return false;
	const conv = settings.conversations.get(conversationId as ConversationKey);
	if (Array.isArray(conv?.tools) && conv.tools.length === 0) return false;
	const ref = held?.things.get(SubagentToolsKind.name)?.at(-1)?.ref as
		| Reference<typeof SubagentToolsKind.contract>
		| undefined;
	return ref?.state.value.kind === "live" && withTicks(ref, "use")?.enabled.value === true;
}

interface Desk {
	harness: () => OpenHarness | undefined;
	starter: () => MachineProcessStarter | undefined;
	settings: () => SessionSettings | null | undefined;
	held: () => Holding | null | undefined;
	widgetMcp: () => WidgetMcpBridge | undefined;
	subagentMcp: () => SubagentMcpBridge | undefined;
}

interface KeptChat {
	readonly chat: BridgeChat;
	readonly folder: string;
	readonly widgetsMcpEnabled: boolean;
	readonly subagentsMcpEnabled: boolean;
	idle: ReturnType<typeof setTimeout> | undefined;
}

export default defineFacet((host, self) => {
	serveNativeAcpProvider(host, self);
});

function serveNativeAcpProvider(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	const desk: Desk = {
		harness: () => undefined,
		starter: () => undefined,
		settings: () => undefined,
		held: () => undefined,
		widgetMcp: () => undefined,
		subagentMcp: () => undefined,
	};
	const chats = new Map<string, KeptChat>();
	const steps = new Map<string, BridgeStep>();
	const learnedCallback = new Map<string, (model: string, size: number) => void>();
	const providerStatus = new Map<string, () => string>();
	const providers = new Set<string>();
	const reportedSizes = new Set<string>();

	contribute(host, "antigravity.acp.native-desk", (part) => {
		const runtime = part.registry(WorkerRuntime);
		const held = part.registry(HeldThings);
		const harness = part.registry(SessionHarness);
		const starter = part.registry(MachineProcesses);
		const settings = part.registry(SessionSettings);
		const busy = part.writable(0);

		part.contribute(HarnessPlugins, [
			defineExtension({ name: "antigravity.acp.mcp-tool-proxy", tasks: [McpToolProxyTask] }),
		]);
		part.contribute(WorkerBusy, busy);
		part.onLive(async (ctx) => {
			const ensureAllowed = (conversationId: string) => {
				if (!isWidgetsAllowedForConversation(settings.value, conversationId)) {
					throw new Error("Widget tools are not permitted in this conversation.");
				}
			};
			const widgetCallCtx = () => withAbortSignal(AbortSignal.timeout(WIDGET_OP_TIMEOUT_MS), BACKGROUND_CONTEXT);

			const widgetMcp = new WidgetMcpBridge(
				{
					isAllowed: (conversationId) => isWidgetsAllowedForConversation(settings.value, conversationId),
					listWidgets: async (conversationId) => {
						ensureAllowed(conversationId);
						const entries = held.value?.things.get(WidgetKind.name) ?? [];
						const out: WidgetSummary[] = [];
						for (const entry of entries) {
							const ref = entry.ref as unknown as Reference<typeof WidgetKind.contract>;
							const readRef = withTicks(ref, "read");
							const sourceRef = withTicks(ref, "source");
							const writeRef = withTicks(ref, "write");
							if (readRef === undefined && sourceRef === undefined && writeRef === undefined) continue;
							out.push({
								id: entry.thing,
								name: ref.name.value,
								newestVersion: readRef?.newest.value.version ?? null,
								writtenAt: readRef?.newest.value.writtenAt ?? null,
								canReadSource: sourceRef !== undefined,
								canReadState: readRef !== undefined,
								canWrite: writeRef !== undefined,
							});
						}
						return out;
					},
					readWidget: async (conversationId, widgetId, version) => {
						ensureAllowed(conversationId);
						const res = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "source", rootCtx);
							return ref.readVersion(version === undefined ? {} : { version }, rootCtx);
						}, widgetCallCtx());
						return {
							widget: widgetId,
							version: res.version,
							writtenAt: res.writtenAt,
							html: res.html,
						};
					},
					readWidgetState: async (conversationId, widgetId) => {
						ensureAllowed(conversationId);
						const state = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "read", rootCtx);
							return ref.widgetState.value;
						}, widgetCallCtx());
						return {
							widget: widgetId,
							revision: state.revision,
							value: state.value as Record<string, unknown>,
						};
					},
					readWidgetErrors: async (conversationId, widgetId) => {
						ensureAllowed(conversationId);
						const reported = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "read", rootCtx);
							return ref.errors.value;
						}, widgetCallCtx());
						return {
							widget: widgetId,
							version: reported.version,
							errors: reported.errors,
						};
					},
					readWidgetFrames: async (conversationId, widgetId) => {
						ensureAllowed(conversationId);
						const frames = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "write", rootCtx);
							return ref.frames.value;
						}, widgetCallCtx());
						return { widget: widgetId, frames };
					},
					makeWidget: async (conversationId, input) => {
						ensureAllowed(conversationId);
						const here = held.value?.here;
						if (!here) throw new Error("Session workspace is not ready yet.");
						const widget = await runtime.value.host.root(async (rootCtx) => {
							const made = await makeAsAgents(
								here,
								input.workspace as WorkspaceId | undefined,
								WidgetKind,
								{ name: input.name, input: { html: input.html } },
								rootCtx,
							);
							if (input.open === true) {
								await (await rootCtx.get(Shows, {})).show({ thing: made as ThingId }, rootCtx);
							}
							return made;
						}, widgetCallCtx());
						return { widget, version: 1, opened: input.open === true };
					},
					writeWidget: async (conversationId, widgetId, html) => {
						ensureAllowed(conversationId);
						const version = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "write", rootCtx);
							return ref.writeVersion({ html }, rootCtx);
						}, widgetCallCtx());
						return { widget: widgetId, version };
					},
					editWidget: async (conversationId, widgetId, edits) => {
						ensureAllowed(conversationId);
						const version = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "write", rootCtx);
							return ref.edit({ edits: edits as WidgetEdit[] }, rootCtx);
						}, widgetCallCtx());
						return { widget: widgetId, version };
					},
					changeWidgetState: async (conversationId, widgetId, ops) => {
						ensureAllowed(conversationId);
						const { revision } = await runtime.value.host.root(async (rootCtx) => {
							const ref = await getThingWith(WidgetKind, widgetId as WidgetId, "read", rootCtx);
							return ref.changeState({ ops: [...ops] }, rootCtx);
						}, widgetCallCtx());
						return { widget: widgetId, revision };
					},
					openWidget: async (conversationId, widgetId) => {
						ensureAllowed(conversationId);
						await runtime.value.host.root(async (rootCtx) => {
							await getThingWith(WidgetKind, widgetId as WidgetId, "read", rootCtx);
							await (await rootCtx.get(Shows, {})).show({ thing: widgetId as ThingId }, rootCtx);
						}, widgetCallCtx());
						return { widget: widgetId, opened: true as const };
					},
				},
				{ serverVersion: PLUGIN_VERSION },
			);

			const subagentsAllowed = (conversationId: string) =>
				isSubagentsAllowedForConversation(settings.value, held.value, conversationId);
			const subagentMcp = new SubagentMcpBridge(
				{
					allowedTools: async (conversationId, signal) => {
						const current = harness.value;
						if (!current || current.closing || !subagentsAllowed(conversationId)) return new Set<string>();
						const callable = await getCallableToolNames(
							current,
							conversationId as ConversationKey,
							withAbortSignal(signal, BACKGROUND_CONTEXT),
						);
						return current === harness.value && !current.closing && subagentsAllowed(conversationId)
							? callable
							: new Set<string>();
					},
					invokeTool: async (conversationId, tool, args, signal) => {
						const current = harness.value;
						if (!current || current.closing || !subagentsAllowed(conversationId)) {
							throw new Error("Subagent tools are unavailable in this conversation.");
						}
						return invokeCallableTool(current, conversationId as ConversationKey, tool, args, signal);
					},
				},
				{ serverVersion: PLUGIN_VERSION },
			);

			desk.harness = () => harness.value;
			desk.starter = () => starter.value;
			desk.settings = () => settings.value;
			desk.held = () => held.value;
			desk.widgetMcp = () => widgetMcp;
			desk.subagentMcp = () => subagentMcp;
			const timer = setInterval(() => {
				for (const [providerId, readStatus] of providerStatus) {
					if (readStatus() !== "signedIn") {
						evictChatsForProvider(chats, steps, providerId, desk);
					}
				}
				const working = [...chats.values()].some(({ chat }) => chat.working) ? 1 : 0;
				if (busy.value !== working) busy.set(working);
			}, 1_000);
			try {
				await untilAborted(ctx);
			} finally {
				clearInterval(timer);
				desk.widgetMcp = () => undefined;
				desk.subagentMcp = () => undefined;
				for (const { chat, idle } of chats.values()) {
					if (idle) clearTimeout(idle);
					chat.close();
				}
				chats.clear();
				steps.clear();
				await Promise.all([widgetMcp.close(), subagentMcp.close()]);
			}
		});

		thingHarness(part, AntigravityConfigKind, (things) => {
			providers.clear();
			learnedCallback.clear();
			providerStatus.clear();
			const activeProviderIds = new Set<string>();
			for (const { thing, ref } of things) {
				providers.add(thing);
				activeProviderIds.add(thing);
				providerStatus.set(thing, () => ref.info.value.status);
				learnedCallback.set(thing, (model, size) => {
					const key = `${thing}/${model}/${size}`;
					if (reportedSizes.has(key)) return;
					reportedSizes.add(key);
					ref.learned?.({ model, size }, BACKGROUND_CONTEXT).catch(() => {});
				});
				// P1-3: If this provider signed out or lost readiness, immediately evict all cached warm chats.
				if (ref.info.value.status !== "signedIn") {
					evictChatsForProvider(chats, steps, thing, desk);
				}
			}
			// Evict cached chats for any removed provider thing.
			for (const [chatKey, kept] of chats) {
				const providerId = chatKey.split("/").at(-1);
				if (providerId && !activeProviderIds.has(providerId)) {
					if (kept.idle) clearTimeout(kept.idle);
					kept.chat.close();
					chats.delete(chatKey);
					evictStepsForPrefix(steps, `${chatKey}:`);
					revokeIfNoChatsLeft(chats, chatKey, desk);
				}
			}
			if (things.length === 0) return {};

			const isProviderInUse = (known: SessionSettings | null | undefined): boolean => {
				if (known?.known !== true) return false;
				const choices = [known.model, ...[...known.conversations.values()].map(({ model }) => model)];
				return choices.some((choice) => choice != null && providers.has(choice.provider));
			};

			return {
				again: againWhen([settings], isProviderInUse),
				tools: isProviderInUse(settings.value) ? [createStepTool(steps)] : [],
				hooks: [
					hook(GenerationTask, {
						beforeRequest: async ({ messages }, api, context) => {
							const { model } = await api.agent(context);
							if (model === undefined || !providers.has(model.provider)) return undefined;
							const marker: Message = {
								role: "user",
								content: `${CONV_MARKER}${api.conversationId}`,
								timestamp: 0,
							};
							return { messages: [...messages, marker] };
						},
					}),
				],
			};
		});
	});

	self.contribute(ModelProviderCode, [
		{
			kind: AntigravityConfigKind.name,
			load: async () => createNativeProvider(desk, chats, steps, learnedCallback),
		},
	]);
}

function createNativeProvider(
	desk: Desk,
	chats: Map<string, KeptChat>,
	steps: Map<string, BridgeStep>,
	learnedCallback: ReadonlyMap<string, (model: string, size: number) => void>,
): Provider {
	const streamSimple: Provider["streamSimple"] = (model, context, options) =>
		streamAcpResponse(model, async () => {
			const last = context.messages.at(-1);
			const isMarked =
				last?.role === "user" && typeof last.content === "string" && last.content.startsWith(CONV_MARKER);
			const conversation = isMarked
				? ((last.content as string).slice(CONV_MARKER.length) as ConversationKey)
				: undefined;
			const messages = isMarked ? context.messages.slice(0, -1) : context.messages;

			const rawLaunch = parseJsonSafe(options?.env?.[ACP_LAUNCH_ENV]);
			if (checkValue(LaunchPayload, rawLaunch) !== undefined) {
				// P1-3: Close any warm process cached for this conversation if authorization/launch failed.
				if (conversation !== undefined) {
					evictChatsForConversation(chats, steps, conversation, desk);
				}
				throw new Error("Antigravity ACP is not configured or not authorized for this session.");
			}
			const launch = rawLaunch as LaunchPayload;

			const harness = desk.harness();
			if (!harness) throw new Error("Pi Roam session is still starting. Please try again.");

			const location =
				conversation === undefined ? undefined : await harness.location(conversation, BACKGROUND_CONTEXT);
			if (location === undefined && conversation !== undefined) {
				throw new Error("Antigravity needs a working folder. Choose a folder below the message box.");
			}

			const key = `${conversation ?? "plain"}/${launch.thing}`;
			let kept = conversation === undefined ? undefined : chats.get(key);
			let plainTempDir: string | undefined;

			const targetLoc = location ?? Object.values(harness.locations.value)[0];
			const deviceLaunch = targetLoc ? resolveDeviceLaunch(launch, targetLoc.machine) : undefined;
			const widgetMcp = desk.widgetMcp();
			const subagentMcp = desk.subagentMcp();
			const wantWidgetsMcp =
				conversation !== undefined &&
				deviceLaunch?.isLocal === true &&
				widgetMcp !== undefined &&
				isWidgetsAllowedForConversation(desk.settings(), String(conversation));
			const wantSubagentsMcp =
				conversation !== undefined &&
				deviceLaunch?.isLocal === true &&
				subagentMcp !== undefined &&
				isSubagentsAllowedForConversation(desk.settings(), desk.held(), String(conversation));

			if (
				kept !== undefined &&
				(kept.folder !== location?.folder ||
					kept.widgetsMcpEnabled !== wantWidgetsMcp ||
					kept.subagentsMcpEnabled !== wantSubagentsMcp)
			) {
				if (kept.idle) clearTimeout(kept.idle);
				await kept.chat.stop();
				kept.chat.close();
				evictStepsForPrefix(steps, `${key}:`);
				if (conversation !== undefined) {
					chats.delete(key);
					revokeIfNoChatsLeft(chats, key, desk);
				}
				kept = undefined;
			}

			if (kept === undefined) {
				if (!targetLoc || !deviceLaunch) {
					throw new Error("Antigravity needs a working folder to run.");
				}
				// P1-4: Plain background requests run in an isolated empty temp directory, never the user's real project folder.
				let runFolder: string = targetLoc.folder;
				if (conversation === undefined) {
					plainTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-plain-"));
					runFolder = plainTempDir;
				}

				const openPipe = async (): Promise<BridgePipe> => {
					const env = await harness.env(targetLoc, BACKGROUND_CONTEXT);
					const starter = desk.starter();
					if (!env || !starter) throw new Error("This session's machine environment is unavailable.");
					return openMachinePipe(starter, env, deviceLaunch);
				};

				const prefix = `${launch.thing}/`;
				const prior = messages.findLast((m) => m.role === "assistant" && m.responseId?.startsWith(prefix));
				const resumeId =
					prior?.role === "assistant" && location !== undefined
						? prior.responseId?.slice(prefix.length)
						: undefined;

				const mcpServers: AcpMcpServer[] = [];
				if (conversation !== undefined) {
					if (wantWidgetsMcp) {
						mcpServers.push(await widgetMcp.ensureDescriptor(String(conversation)));
					} else {
						widgetMcp?.revokeConversation(String(conversation));
					}
					if (wantSubagentsMcp) {
						mcpServers.push(await subagentMcp.ensureDescriptor(String(conversation)));
					} else {
						subagentMcp?.revokeConversation(String(conversation));
					}
				}

				const chat = new BridgeChat({
					open: openPipe,
					folder: runFolder,
					authMethod: deviceLaunch.authMethod,
					resume: resumeId,
					mcpServers,
				});
				if (resumeId && prior) chat.heard = prior.timestamp;
				kept = {
					chat,
					folder: runFolder,
					widgetsMcpEnabled: wantWidgetsMcp,
					subagentsMcpEnabled: wantSubagentsMcp,
					idle: undefined,
				};
				if (conversation !== undefined) chats.set(key, kept);
			}

			const { chat } = kept;
			if (kept.idle) clearTimeout(kept.idle);
			if (conversation !== undefined) {
				const entry = kept;
				const scheduleIdle = () => {
					if (entry.idle) clearTimeout(entry.idle);
					entry.idle = setTimeout(() => {
						if (chat.working) {
							scheduleIdle();
							return;
						}
						chat.close();
						if (chats.get(key) === entry) {
							chats.delete(key);
							evictStepsForPrefix(steps, `${key}:`);
							revokeIfNoChatsLeft(chats, key, desk);
						}
					}, IDLE_EVICT_MS);
					entry.idle.unref?.();
				};
				scheduleIdle();
			}

			return {
				chat,
				providerThing: launch.thing,
				choice: {
					model: model.id,
					effort:
						options?.reasoning === undefined
							? undefined
							: (model.thinkingLevelMap?.[options.reasoning] ?? undefined),
					mode: conversation === undefined ? "default" : launch.mode,
				},
				messages,
				signal: options?.signal,
				onStep: (step) => {
					const stepKey = `${key}:${step.id}`;
					steps.set(stepKey, step);
					return stepKey;
				},
				plain: conversation === undefined,
				onContextSize: (size) => learnedCallback.get(launch.thing)?.(model.id, size),
				...(plainTempDir
					? {
							onFinish: async () => {
								await fs.rm(plainTempDir!, { recursive: true, force: true }).catch(() => {});
							},
						}
					: {}),
			};
		});

	return {
		id: "antigravity-acp",
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity", resolve: async () => ({ auth: {} }) } },
		getModels: () => [],
		stream: streamSimple as unknown as Provider["stream"],
		streamSimple,
	};
}

function resolveDeviceLaunch(
	launch: LaunchPayload,
	machineId: string,
): {
	readonly argv: readonly string[];
	readonly env: Record<string, string>;
	readonly authMethod: LaunchPayload["authMethod"];
	readonly isLocal: boolean;
} {
	const rawMap = parseJsonSafe(launch.devices);
	if (typeof rawMap === "object" && rawMap !== null && !Array.isArray(rawMap)) {
		const map = rawMap as Record<string, DeviceLaunchEntry>;
		const matched = map[machineId];
		if (matched && Array.isArray(matched.argv) && typeof matched.env === "object" && matched.env !== null) {
			return {
				argv: matched.argv,
				env: { ...matched.env },
				authMethod: matched.authMethod ?? launch.authMethod,
				isLocal: matched.isLocal === true,
			};
		}
		// Never leak server-local binary paths, HOME, PATH, or profileDir to an unconfigured remote device.
		if (Object.keys(map).some((k) => k !== "local")) {
			return {
				argv: ["agy", "acp"],
				env: {},
				authMethod: launch.authMethod,
				isLocal: false,
			};
		}
		if (map.local && Array.isArray(map.local.argv) && typeof map.local.env === "object" && map.local.env !== null) {
			return {
				argv: map.local.argv,
				env: { ...map.local.env },
				authMethod: map.local.authMethod ?? launch.authMethod,
				isLocal: map.local.isLocal !== false,
			};
		}
	}
	return {
		argv: launch.argv,
		env: (parseJsonSafe(launch.env) as Record<string, string> | null) ?? {},
		authMethod: launch.authMethod,
		isLocal: true,
	};
}

async function openMachinePipe(
	starter: MachineProcessStarter,
	env: Parameters<MachineProcessStarter["start"]>[0],
	launch: { readonly argv: readonly string[]; readonly env: Record<string, string> },
): Promise<BridgePipe> {
	const decoder = new TextDecoder();
	let stderrTail = "";
	let stdoutHandler: ((chunk: string) => void) | undefined;
	const buffered: string[] = [];

	const proc = await starter.start(
		env,
		{
			argv: launch.argv,
			env: launch.env,
			onStdout: (bytes) => {
				const text = decoder.decode(bytes, { stream: true });
				if (stdoutHandler) stdoutHandler(text);
				else buffered.push(text);
			},
			onStderr: (bytes) => {
				stderrTail = (stderrTail + Buffer.from(bytes).toString("utf8")).slice(-4_096);
			},
		},
		BACKGROUND_CONTEXT,
	);

	return {
		write: (bytes) => proc.write(bytes),
		onStdout: (handler) => {
			stdoutHandler = handler;
			for (const chunk of buffered.splice(0)) handler(chunk);
		},
		stderr: () => stderrTail,
		ended: proc.exited.catch(() => undefined),
		close: () => proc.close(),
	};
}

interface PermissionCheckpoint {
	readonly request: RequestId;
}

function createStepTool(steps: Map<string, BridgeStep>) {
	return defineTool({
		name: STEP_TOOL_NAME,
		direct: true,
		description: "Internal bridge displaying an Antigravity ACP step. Do not call directly.",
		parameters: StepArgs,
		execute: async ({ step: id }, api, context) => {
			const step = steps.get(id);
			if (!step) {
				return {
					output: [{ type: "text", text: "Antigravity was restarted before this step finished." }],
					isError: true,
				};
			}

			const waitSettled = async (running: BridgeStep): Promise<void> => {
				try {
					await running.settled(context.abortSignal);
				} catch (error) {
					steps.delete(id);
					await running.stop();
					throw error;
				}
			};

			// Resume from a native Pi Roam permission approval request if checkpointed.
			if (checkValue(obj({ request: str() }), api.checkpoint) === undefined) {
				const { request } = api.checkpoint as unknown as PermissionCheckpoint;
				const settled = await api.readSignal(RequestSettled, request, context);
				if (settled === undefined && step.asks !== undefined) {
					return { kind: "sleep", checkpoint: { request }, signals: [RequestSettled.key(request)] };
				}
				if (step.asks !== undefined) {
					const fallbackDeny = step.asks.answers.find((a) => !a.allows)?.id;
					if (settled?.kind === "value") {
						const { status, result } = settled.value;
						const choice =
							typeof result === "object" && result !== null && "choice" in result ? result.choice : undefined;
						const valid = typeof choice === "string" && step.asks.answers.some((o) => o.id === choice);
						step.asks.answer(status === "resolved" && valid ? choice : fallbackDeny);
					} else {
						step.asks.answer(fallbackDeny);
					}
				}
			}

			await waitSettled(step);

			// If `agy acp` paused asking for permission, raise a native Pi Roam Request (shows in chat & Inbox).
			if (step.asks !== undefined) {
				const { title, detail, answers } = step.asks;
				const { request, status } = await raiseAsAgents(
					AntigravityPermissionRequest,
					{
						input: {
							title: title.slice(0, 2_000),
							detail: detail.slice(0, 20_000),
							answers: answers.map((a) => ({
								id: a.id,
								name: a.name,
								allows: a.allows,
								...(a.warning !== undefined ? { warning: a.warning } : {}),
							})),
						},
						why: "Antigravity",
					},
					context,
				);
				if (status === "open" || status === "resolved") {
					return { kind: "sleep", checkpoint: { request }, signals: [RequestSettled.key(request)] };
				}
				step.asks.answer(undefined);
				await waitSettled(step);
			}

			steps.delete(id);
			const textOut = step.output || step.input || step.title || "Done";
			const clipped =
				textOut.length > STEP_OUTPUT_MAX ? `${textOut.slice(0, STEP_OUTPUT_MAX)}\n… [truncated]` : textOut;
			return {
				output: [{ type: "text", text: clipped }],
				details: { output: clipped },
				isError: step.status === "failed",
			};
		},
		cancel: async ({ step: id }) => {
			await steps.get(id)?.stop();
			steps.delete(id);
		},
	});
}

function evictStepsForPrefix(steps: Map<string, BridgeStep>, prefix: string): void {
	for (const key of steps.keys()) {
		if (key.startsWith(prefix)) steps.delete(key);
	}
}

function revokeIfNoChatsLeft(chats: Map<string, KeptChat>, chatKey: string, desk: Desk): void {
	const sep = chatKey.lastIndexOf("/");
	if (sep <= 0) return;
	const convId = chatKey.slice(0, sep);
	if (convId === "plain") return;
	const prefix = `${convId}/`;
	const remaining = [...chats].filter(([key]) => key.startsWith(prefix));
	if (remaining.length === 0) desk.widgetMcp()?.revokeConversation(convId);
	if (!remaining.some(([, kept]) => kept.subagentsMcpEnabled)) desk.subagentMcp()?.revokeConversation(convId);
}

function evictChatsForProvider(
	chats: Map<string, KeptChat>,
	steps: Map<string, BridgeStep>,
	providerId: string,
	desk: Desk,
): void {
	const suffix = `/${providerId}`;
	for (const [key, kept] of chats) {
		if (!key.endsWith(suffix)) continue;
		if (kept.idle) clearTimeout(kept.idle);
		kept.chat.close();
		chats.delete(key);
		evictStepsForPrefix(steps, `${key}:`);
		revokeIfNoChatsLeft(chats, key, desk);
	}
}

function evictChatsForConversation(
	chats: Map<string, KeptChat>,
	steps: Map<string, BridgeStep>,
	conversation: ConversationKey,
	desk: Desk,
): void {
	const prefix = `${conversation}/`;
	for (const [key, kept] of chats) {
		if (!key.startsWith(prefix)) continue;
		if (kept.idle) clearTimeout(kept.idle);
		kept.chat.close();
		chats.delete(key);
		evictStepsForPrefix(steps, `${key}:`);
	}
	desk.widgetMcp()?.revokeConversation(String(conversation));
	desk.subagentMcp()?.revokeConversation(String(conversation));
}

function parseJsonSafe(raw: string | undefined): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}
