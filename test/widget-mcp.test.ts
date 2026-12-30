// Unit tests for the authenticated loopback HTTP read-only widget MCP bridge (`provider/widget-mcp.ts`).
// Uses only Node built-ins so it runs directly under Pi Roam's bundled Node runtime.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	WidgetMcpBridge,
	type WidgetMcpAuditEntry,
	type WidgetReadHost,
	type WidgetSourceRead,
	type WidgetStateRead,
	type WidgetSummary,
} from "../provider/widget-mcp.ts";

interface RpcResponse {
	readonly status: number;
	readonly text: string;
	readonly json?: {
		readonly jsonrpc?: string;
		readonly id?: unknown;
		readonly result?: Record<string, unknown>;
		readonly error?: { readonly code: number; readonly message: string };
	};
}

async function postRpc(
	url: string,
	token: string | undefined,
	body: string | Record<string, unknown>,
	extraHeaders?: Record<string, string>,
): Promise<RpcResponse> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
		...extraHeaders,
	};
	const res = await fetch(url, {
		method: "POST",
		headers,
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await res.text();
	if (!text) return { status: res.status, text };
	try {
		return { status: res.status, text, json: JSON.parse(text) };
	} catch {
		return { status: res.status, text };
	}
}

function bearerToken(authHeader: string): string {
	return authHeader.replace(/^Bearer\s+/i, "");
}

describe("WidgetMcpBridge", () => {
	const bridges: WidgetMcpBridge[] = [];

	afterEach(async () => {
		while (bridges.length > 0) {
			await bridges.pop()!.close();
		}
	});

	function makeBridge(host: WidgetReadHost, onAudit?: (entry: WidgetMcpAuditEntry) => void): WidgetMcpBridge {
		const bridge = new WidgetMcpBridge(host, { serverVersion: "0.5.2-test", onAudit });
		bridges.push(bridge);
		return bridge;
	}

	it("enforces Bearer auth, method/path checks, body size limit, and token revocation", async () => {
		const bridge = makeBridge({
			isAllowed: () => true,
			listWidgets: async () => [],
			readWidget: async () => {
				throw new Error("unused");
			},
			readWidgetState: async () => {
				throw new Error("unused");
			},
		});

		const desc = await bridge.ensureDescriptor("conv-1");
		const token = bearerToken(desc.headers[0]!.value);
		const url = new URL(desc.url);

		// Missing / wrong token -> 401
		const missing = await postRpc(desc.url, undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(missing.status, 401);
		const wrong = await postRpc(desc.url, "bad-token", { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(wrong.status, 401);

		// GET / DELETE -> 405
		const getRes = await fetch(desc.url, { method: "GET", headers: { authorization: `Bearer ${token}` } });
		assert.equal(getRes.status, 405);
		const delRes = await fetch(desc.url, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
		assert.equal(delRes.status, 405);

		// Wrong path -> 404
		const notFound = await postRpc(`http://${url.host}/other`, token, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(notFound.status, 404);

		// Oversized body -> 413
		const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(70 * 1024) });
		const tooLarge = await postRpc(desc.url, token, huge);
		assert.equal(tooLarge.status, 413);

		// Valid ping works before revocation
		const ok = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(ok.status, 200);
		assert.deepEqual(ok.json?.result, {});

		// Revoked token -> 401
		bridge.revokeConversation("conv-1");
		const revoked = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 2, method: "ping" });
		assert.equal(revoked.status, 401);
	});

	it("handles MCP handshake and advertises strictly read-only widget tools", async () => {
		const bridge = makeBridge({
			isAllowed: () => true,
			listWidgets: async () => [],
			readWidget: async () => {
				throw new Error("unused");
			},
			readWidgetState: async () => {
				throw new Error("unused");
			},
		});

		const desc = await bridge.ensureDescriptor("conv-1");
		const token = bearerToken(desc.headers[0]!.value);

		const discover = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 1, method: "server/discover" });
		assert.equal(discover.status, 200);
		assert.equal(discover.json?.error?.code, -32601);

		const init = await postRpc(desc.url, token, {
			jsonrpc: "2.0",
			id: 2,
			method: "initialize",
			params: { protocolVersion: "2025-11-25" },
		});
		assert.equal(init.status, 200);
		assert.equal(init.json?.result?.protocolVersion, "2025-11-25");
		assert.deepEqual(init.json?.result?.capabilities, { tools: {} });

		const notif = await postRpc(desc.url, token, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
		assert.equal(notif.status, 202);
		assert.equal(notif.text, "");

		const ping = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 3, method: "ping" });
		assert.equal(ping.status, 200);
		assert.deepEqual(ping.json?.result, {});

		const list = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 4, method: "tools/list" });
		assert.equal(list.status, 200);
		const tools = list.json?.result?.tools as Array<{
			name: string;
			annotations: { readOnlyHint: boolean; destructiveHint: boolean };
		}>;
		assert.deepEqual(
			tools.map((t) => t.name),
			["roam_list_widgets", "roam_read_widget", "roam_read_widget_state"],
		);
		for (const tool of tools) {
			assert.equal(tool.annotations.readOnlyHint, true);
			assert.equal(tool.annotations.destructiveHint, false);
		}
	});

	it("returns live widget list, updated HTML versions, and live JSON state", async () => {
		let currentHtml = "<html>v1-alpha</html>";
		let currentVersion = 1;
		let currentState: WidgetStateRead = { widget: "w-1", revision: 3, value: { checked: false } };

		const bridge = makeBridge({
			isAllowed: () => true,
			listWidgets: async (): Promise<readonly WidgetSummary[]> => [
				{
					id: "w-1",
					name: "Live Widget",
					newestVersion: currentVersion,
					writtenAt: 1000,
					canReadSource: true,
					canReadState: true,
				},
			],
			readWidget: async (_conv, widgetId, version): Promise<WidgetSourceRead> => {
				if (widgetId !== "w-1") throw new Error("forbidden");
				return {
					widget: widgetId,
					version: version ?? currentVersion,
					writtenAt: 1000 + currentVersion,
					html: currentHtml,
				};
			},
			readWidgetState: async (_conv, widgetId): Promise<WidgetStateRead> => {
				if (widgetId !== "w-1") throw new Error("forbidden");
				return currentState;
			},
		});

		const desc = await bridge.ensureDescriptor("conv-live");
		const token = bearerToken(desc.headers[0]!.value);

		const listRes = await postRpc(desc.url, token, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "roam_list_widgets", arguments: {} },
		});
		const listPayload = JSON.parse((listRes.json?.result?.content as [{ text: string }])[0].text);
		assert.equal(listPayload.widgets.length, 1);
		assert.equal(listPayload.widgets[0].newestVersion, 1);

		const readV1 = await postRpc(desc.url, token, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "roam_read_widget", arguments: { widget: "w-1" } },
		});
		const v1Payload = JSON.parse((readV1.json?.result?.content as [{ text: string }])[0].text);
		assert.equal(v1Payload.version, 1);
		assert.equal(v1Payload.html, "<html>v1-alpha</html>");

		// Mutate live widget HTML and state
		currentVersion = 2;
		currentHtml = "<html>v2-beta</html>";
		currentState = { widget: "w-1", revision: 4, value: { checked: true, note: "updated" } };

		const readV2 = await postRpc(desc.url, token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "roam_read_widget", arguments: { widget: "w-1" } },
		});
		const v2Payload = JSON.parse((readV2.json?.result?.content as [{ text: string }])[0].text);
		assert.equal(v2Payload.version, 2);
		assert.equal(v2Payload.html, "<html>v2-beta</html>");

		const stateRes = await postRpc(desc.url, token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "roam_read_widget_state", arguments: { widget: "w-1" } },
		});
		const statePayload = JSON.parse((stateRes.json?.result?.content as [{ text: string }])[0].text);
		assert.equal(statePayload.revision, 4);
		assert.deepEqual(statePayload.value, { checked: true, note: "updated" });
	});

	it("fails closed for disallowed conversations, dynamic revocation, and forbidden widgets", async () => {
		const allowed = new Set<string>(["conv-allowed"]);
		let readCalls = 0;
		const audits: WidgetMcpAuditEntry[] = [];

		const bridge = makeBridge(
			{
				isAllowed: (conv) => allowed.has(conv),
				listWidgets: async () => [],
				readWidget: async (_conv, widgetId) => {
					readCalls++;
					if (widgetId === "w-other-session") {
						throw new Error("w-other-session is no pi__html_widgets__widget you can reach (forbidden)");
					}
					return { widget: widgetId, version: 1, writtenAt: 1, html: "<p>ok</p>" };
				},
				readWidgetState: async (_conv, widgetId) => {
					readCalls++;
					throw new Error(`${widgetId} forbidden`);
				},
			},
			(entry) => audits.push(entry),
		);

		// Disallowed conversation (e.g. tools: [] like subagent 645)
		const deniedDesc = await bridge.ensureDescriptor("conv-denied");
		const deniedToken = bearerToken(deniedDesc.headers[0]!.value);
		const deniedList = await postRpc(deniedDesc.url, deniedToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		assert.deepEqual(deniedList.json?.result?.tools, []);

		const deniedCall = await postRpc(deniedDesc.url, deniedToken, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "roam_read_widget", arguments: { widget: "w-ok" } },
		});
		assert.equal(deniedCall.json?.result?.isError, true);
		assert.equal(readCalls, 0);

		// Allowed conversation hitting a foreign widget -> host error returned cleanly, no leaked content
		const allowedDesc = await bridge.ensureDescriptor("conv-allowed");
		const allowedToken = bearerToken(allowedDesc.headers[0]!.value);
		const foreignCall = await postRpc(allowedDesc.url, allowedToken, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "roam_read_widget", arguments: { widget: "w-other-session" } },
		});
		assert.equal(foreignCall.json?.result?.isError, true);
		const foreignText = (foreignCall.json?.result?.content as [{ text: string }])[0].text;
		assert.match(foreignText, /forbidden/i);
		assert.equal(readCalls, 1);

		// Dynamic allowlist revocation mid-session blocks subsequent call immediately
		allowed.delete("conv-allowed");
		const afterRevoke = await postRpc(allowedDesc.url, allowedToken, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "roam_read_widget", arguments: { widget: "w-ok" } },
		});
		assert.equal(afterRevoke.json?.result?.isError, true);
		assert.equal(readCalls, 1);
		assert.ok(audits.some((a) => a.conversationId === "conv-allowed" && a.ok === false));
	});

	it("rejects invalid arguments and unknown extra keys without invoking host", async () => {
		let hostCalls = 0;
		const bridge = makeBridge({
			isAllowed: () => true,
			listWidgets: async () => {
				hostCalls++;
				return [];
			},
			readWidget: async () => {
				hostCalls++;
				throw new Error("should not run");
			},
			readWidgetState: async () => {
				hostCalls++;
				throw new Error("should not run");
			},
		});

		const desc = await bridge.ensureDescriptor("conv-1");
		const token = bearerToken(desc.headers[0]!.value);

		const badCases = [
			{ name: "roam_list_widgets", arguments: { extra: true } },
			{ name: "roam_read_widget", arguments: {} },
			{ name: "roam_read_widget", arguments: { widget: "   " } },
			{ name: "roam_read_widget", arguments: { widget: "w-1", version: 0 } },
			{ name: "roam_read_widget", arguments: { widget: "w-1", version: 1.5 } },
			{ name: "roam_read_widget", arguments: { widget: "w-1", extra: "nope" } },
			{ name: "roam_read_widget_state", arguments: { widget: "" } },
			{ name: "roam_read_widget_state", arguments: { widget: "w-1", version: 1 } },
			{ name: "roam_write_widget", arguments: { widget: "w-1", html: "evil" } },
		];

		for (let i = 0; i < badCases.length; i++) {
			const res = await postRpc(desc.url, token, {
				jsonrpc: "2.0",
				id: i + 1,
				method: "tools/call",
				params: badCases[i],
			});
			assert.equal(res.status, 200);
			assert.equal(res.json?.result?.isError, true, `case ${i} (${badCases[i]!.name}) should error`);
		}
		assert.equal(hostCalls, 0);
	});
});
