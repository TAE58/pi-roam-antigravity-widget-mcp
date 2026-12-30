// Unit tests for the authenticated loopback HTTP widget MCP bridge (`provider/widget-mcp.ts`).
// Uses only Node built-ins so it runs directly under Pi Roam's bundled Node runtime.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	WidgetMcpBridge,
	type WidgetHost,
	type WidgetMcpAuditEntry,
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

function createNoopHost(isAllowed: (conv: string) => boolean = () => true): WidgetHost {
	return {
		isAllowed,
		listWidgets: async () => [],
		readWidget: async () => {
			throw new Error("unused");
		},
		readWidgetState: async () => {
			throw new Error("unused");
		},
		readWidgetErrors: async () => {
			throw new Error("unused");
		},
		readWidgetFrames: async () => {
			throw new Error("unused");
		},
		makeWidget: async () => {
			throw new Error("unused");
		},
		writeWidget: async () => {
			throw new Error("unused");
		},
		editWidget: async () => {
			throw new Error("unused");
		},
		changeWidgetState: async () => {
			throw new Error("unused");
		},
		openWidget: async () => {
			throw new Error("unused");
		},
	};
}

function parseToolPayload(res: RpcResponse): Record<string, unknown> {
	return JSON.parse((res.json?.result?.content as [{ text: string }])[0].text);
}

describe("WidgetMcpBridge", () => {
	const bridges: WidgetMcpBridge[] = [];

	afterEach(async () => {
		while (bridges.length > 0) {
			await bridges.pop()!.close();
		}
	});

	function makeBridge(
		host: WidgetHost,
		opts?: { readonly maxBodyBytes?: number; readonly onAudit?: (entry: WidgetMcpAuditEntry) => void },
	): WidgetMcpBridge {
		const bridge = new WidgetMcpBridge(host, { serverVersion: "0.5.2-test", ...opts });
		bridges.push(bridge);
		return bridge;
	}

	it("enforces Bearer auth, method/path checks, body size limit, and token revocation", async () => {
		const bridge = makeBridge(createNoopHost(), { maxBodyBytes: 64 * 1024 });

		const desc = await bridge.ensureDescriptor("conv-1");
		const token = bearerToken(desc.headers[0]!.value);
		const url = new URL(desc.url);

		const missing = await postRpc(desc.url, undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(missing.status, 401);
		const wrong = await postRpc(desc.url, "bad-token", { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(wrong.status, 401);

		const getRes = await fetch(desc.url, { method: "GET", headers: { authorization: `Bearer ${token}` } });
		assert.equal(getRes.status, 405);
		const delRes = await fetch(desc.url, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
		assert.equal(delRes.status, 405);

		const notFound = await postRpc(`http://${url.host}/other`, token, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(notFound.status, 404);

		const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(70 * 1024) });
		const tooLarge = await postRpc(desc.url, token, huge);
		assert.equal(tooLarge.status, 413);

		const ok = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(ok.status, 200);
		assert.deepEqual(ok.json?.result, {});

		bridge.revokeConversation("conv-1");
		const revoked = await postRpc(desc.url, token, { jsonrpc: "2.0", id: 2, method: "ping" });
		assert.equal(revoked.status, 401);
	});

	it("handles MCP handshake and advertises all 10 widget tools with accurate annotations", async () => {
		const bridge = makeBridge(createNoopHost());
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
			[
				"roam_list_widgets",
				"roam_read_widget",
				"roam_read_widget_state",
				"roam_widget_errors",
				"roam_widget_frames",
				"roam_make_widget",
				"roam_write_widget",
				"roam_edit_widget",
				"roam_change_widget_state",
				"roam_open_widget",
			],
		);
		const readOnlyNames = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
		const writeNames = tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name);
		assert.deepEqual(readOnlyNames, [
			"roam_list_widgets",
			"roam_read_widget",
			"roam_read_widget_state",
			"roam_widget_errors",
			"roam_widget_frames",
		]);
		assert.deepEqual(writeNames, [
			"roam_make_widget",
			"roam_write_widget",
			"roam_edit_widget",
			"roam_change_widget_state",
			"roam_open_widget",
		]);
		for (const tool of tools) {
			assert.equal(tool.annotations.destructiveHint, false);
		}
	});

	it("supports full widget lifecycle including >100 KiB HTML under default 4 MiB limit", async () => {
		const widgets = new Map<
			string,
			{ name: string; version: number; html: string; state: Record<string, unknown>; revision: number }
		>();
		const openedIds: string[] = [];
		let seq = 1;

		const bridge = makeBridge({
			isAllowed: () => true,
			listWidgets: async (): Promise<readonly WidgetSummary[]> =>
				[...widgets.entries()].map(([id, w]) => ({
					id,
					name: w.name,
					newestVersion: w.version,
					writtenAt: 1000 + w.version,
					canReadSource: true,
					canReadState: true,
					canWrite: true,
				})),
			readWidget: async (_c, id, version) => {
				const w = widgets.get(id);
				if (!w) throw new Error("forbidden");
				return { widget: id, version: version ?? w.version, writtenAt: 1000 + w.version, html: w.html };
			},
			readWidgetState: async (_c, id) => {
				const w = widgets.get(id);
				if (!w) throw new Error("forbidden");
				return { widget: id, revision: w.revision, value: w.state };
			},
			readWidgetErrors: async (_c, id) => {
				const w = widgets.get(id);
				if (!w) throw new Error("forbidden");
				return { widget: id, version: w.version, errors: [{ kind: "console", text: "boom" }] };
			},
			readWidgetFrames: async (_c, id) => {
				if (!widgets.has(id)) throw new Error("forbidden");
				return { widget: id, frames: [{ frame: "f1", visible: true }] };
			},
			makeWidget: async (_c, input) => {
				const id = `w-${seq++}`;
				widgets.set(id, { name: input.name, version: 1, html: input.html, state: {}, revision: 0 });
				if (input.open) openedIds.push(id);
				return { widget: id, version: 1, opened: input.open === true };
			},
			writeWidget: async (_c, id, html) => {
				const w = widgets.get(id);
				if (!w) throw new Error("forbidden");
				w.html = html;
				w.version += 1;
				return { widget: id, version: w.version };
			},
			editWidget: async (_c, id, edits) => {
				const w = widgets.get(id);
				if (!w) throw new Error("forbidden");
				let next = w.html;
				for (const e of edits) next = next.replace(e.old, e.new);
				w.html = next;
				w.version += 1;
				return { widget: id, version: w.version };
			},
			changeWidgetState: async (_c, id, ops) => {
				const w = widgets.get(id);
				if (!w) throw new Error("forbidden");
				for (const op of ops) {
					const [verb, path, value] = op as [string, string[], unknown];
					if (verb === "s" && path.length === 1) w.state[path[0]!] = value;
				}
				w.revision += 1;
				return { widget: id, revision: w.revision };
			},
			openWidget: async (_c, id) => {
				if (!widgets.has(id)) throw new Error("forbidden");
				openedIds.push(id);
				return { widget: id, opened: true };
			},
		});

		const desc = await bridge.ensureDescriptor("conv-full");
		const token = bearerToken(desc.headers[0]!.value);
		const callTool = (id: number, name: string, args: Record<string, unknown>) =>
			postRpc(desc.url, token, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

		// Make widget with open: true
		const made = parseToolPayload(
			await callTool(1, "roam_make_widget", { name: "Checklist", html: "<p>hello</p>", open: true }),
		);
		assert.deepEqual(made, { widget: "w-1", version: 1, opened: true });

		// Make >100 KiB HTML widget under default 4 MiB body limit
		const bigHtml = `<html><body>${"a".repeat(120 * 1024)}</body></html>`;
		const madeBig = parseToolPayload(await callTool(2, "roam_make_widget", { name: "Big", html: bigHtml }));
		assert.deepEqual(madeBig, { widget: "w-2", version: 1, opened: false });

		// Edit widget
		const edited = parseToolPayload(
			await callTool(3, "roam_edit_widget", { widget: "w-1", edits: [{ old: "hello", new: "updated" }] }),
		);
		assert.deepEqual(edited, { widget: "w-1", version: 2 });
		const afterEdit = parseToolPayload(await callTool(4, "roam_read_widget", { widget: "w-1" }));
		assert.equal(afterEdit.html, "<p>updated</p>");

		// Write widget whole
		const written = parseToolPayload(await callTool(5, "roam_write_widget", { widget: "w-1", html: "<div>v3</div>" }));
		assert.deepEqual(written, { widget: "w-1", version: 3 });

		// Change state + read state
		const changed = parseToolPayload(
			await callTool(6, "roam_change_widget_state", { widget: "w-1", ops: [["s", ["done:1"], true]] }),
		);
		assert.deepEqual(changed, { widget: "w-1", revision: 1 });
		const state = parseToolPayload(await callTool(7, "roam_read_widget_state", { widget: "w-1" }));
		assert.deepEqual(state, { widget: "w-1", revision: 1, value: { "done:1": true } });

		// Errors, frames, open, list
		const errors = parseToolPayload(await callTool(8, "roam_widget_errors", { widget: "w-1" }));
		assert.equal(errors.version, 3);
		assert.equal((errors.errors as unknown[]).length, 1);

		const frames = parseToolPayload(await callTool(9, "roam_widget_frames", { widget: "w-1" }));
		assert.equal((frames.frames as unknown[]).length, 1);

		const opened = parseToolPayload(await callTool(10, "roam_open_widget", { widget: "w-2" }));
		assert.deepEqual(opened, { widget: "w-2", opened: true });
		assert.deepEqual(openedIds, ["w-1", "w-2"]);

		const listed = parseToolPayload(await callTool(11, "roam_list_widgets", {}));
		assert.equal((listed.widgets as WidgetSummary[]).length, 2);
		assert.equal((listed.widgets as WidgetSummary[])[0]!.canWrite, true);
	});

	it("fails closed for disallowed conversations, revocation, and forbidden foreign widgets", async () => {
		const allowed = new Set<string>(["conv-allowed"]);
		let hostCalls = 0;
		const audits: WidgetMcpAuditEntry[] = [];

		const bridge = makeBridge(
			{
				isAllowed: (conv) => allowed.has(conv),
				listWidgets: async () => {
					hostCalls++;
					return [];
				},
				readWidget: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				readWidgetState: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				readWidgetErrors: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				readWidgetFrames: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				makeWidget: async () => {
					hostCalls++;
					throw new Error("forbidden");
				},
				writeWidget: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				editWidget: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				changeWidgetState: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
				openWidget: async (_c, id) => {
					hostCalls++;
					throw new Error(`${id} forbidden`);
				},
			},
			{ onAudit: (entry) => audits.push(entry) },
		);

		const deniedDesc = await bridge.ensureDescriptor("conv-denied");
		const deniedToken = bearerToken(deniedDesc.headers[0]!.value);
		const deniedList = await postRpc(deniedDesc.url, deniedToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
		assert.deepEqual(deniedList.json?.result?.tools, []);

		for (const [idx, tool] of [
			{ name: "roam_make_widget", arguments: { name: "x", html: "<p>x</p>" } },
			{ name: "roam_write_widget", arguments: { widget: "w-1", html: "<p>x</p>" } },
			{ name: "roam_edit_widget", arguments: { widget: "w-1", edits: [{ old: "a", new: "b" }] } },
			{ name: "roam_change_widget_state", arguments: { widget: "w-1", ops: [["s", ["a"], 1]] } },
			{ name: "roam_open_widget", arguments: { widget: "w-1" } },
		].entries()) {
			const res = await postRpc(deniedDesc.url, deniedToken, {
				jsonrpc: "2.0",
				id: idx + 10,
				method: "tools/call",
				params: tool,
			});
			assert.equal(res.json?.result?.isError, true);
		}
		assert.equal(hostCalls, 0);

		const allowedDesc = await bridge.ensureDescriptor("conv-allowed");
		const allowedToken = bearerToken(allowedDesc.headers[0]!.value);
		for (const [idx, tool] of [
			{ name: "roam_write_widget", arguments: { widget: "w-other", html: "<p>x</p>" } },
			{ name: "roam_edit_widget", arguments: { widget: "w-other", edits: [{ old: "a", new: "b" }] } },
			{ name: "roam_change_widget_state", arguments: { widget: "w-other", ops: [["s", ["a"], 1]] } },
			{ name: "roam_open_widget", arguments: { widget: "w-other" } },
		].entries()) {
			const res = await postRpc(allowedDesc.url, allowedToken, {
				jsonrpc: "2.0",
				id: idx + 20,
				method: "tools/call",
				params: tool,
			});
			assert.equal(res.json?.result?.isError, true);
			assert.match((res.json?.result?.content as [{ text: string }])[0].text, /forbidden/i);
		}
		assert.equal(hostCalls, 4);

		allowed.delete("conv-allowed");
		const afterRevoke = await postRpc(allowedDesc.url, allowedToken, {
			jsonrpc: "2.0",
			id: 99,
			method: "tools/call",
			params: { name: "roam_read_widget", arguments: { widget: "w-ok" } },
		});
		assert.equal(afterRevoke.json?.result?.isError, true);
		assert.equal(hostCalls, 4);
		assert.ok(audits.some((a) => a.conversationId === "conv-allowed" && a.ok === false));
	});

	it("rejects invalid arguments and unknown extra keys with schema hints without invoking host", async () => {
		let hostCalls = 0;
		const bridge = makeBridge({
			isAllowed: () => true,
			listWidgets: async () => (hostCalls++, []),
			readWidget: async () => (hostCalls++, { widget: "", version: 1, writtenAt: 1, html: "" }),
			readWidgetState: async () => (hostCalls++, { widget: "", revision: 0, value: {} }),
			readWidgetErrors: async () => (hostCalls++, { widget: "", version: 1, errors: [] }),
			readWidgetFrames: async () => (hostCalls++, { widget: "", frames: [] }),
			makeWidget: async () => (hostCalls++, { widget: "", version: 1, opened: false }),
			writeWidget: async () => (hostCalls++, { widget: "", version: 1 }),
			editWidget: async () => (hostCalls++, { widget: "", version: 1 }),
			changeWidgetState: async () => (hostCalls++, { widget: "", revision: 1 }),
			openWidget: async () => (hostCalls++, { widget: "", opened: true }),
		});

		const desc = await bridge.ensureDescriptor("conv-1");
		const token = bearerToken(desc.headers[0]!.value);

		const badCases = [
			{ name: "roam_list_widgets", arguments: { extra: true } },
			{ name: "roam_read_widget", arguments: { id: "w-1" } },
			{ name: "roam_read_widget", arguments: { widget: "w-1", version: 0 } },
			{ name: "roam_read_widget", arguments: { widget: "w-1", version: 1.5 } },
			{ name: "roam_read_widget_state", arguments: { widget: "" } },
			{ name: "roam_widget_errors", arguments: { widget: "w-1", extra: 1 } },
			{ name: "roam_widget_frames", arguments: {} },
			{ name: "roam_make_widget", arguments: { name: "   ", html: "<p>x</p>" } },
			{ name: "roam_make_widget", arguments: { name: "x".repeat(201), html: "<p>x</p>" } },
			{ name: "roam_make_widget", arguments: { name: "ok", html: "" } },
			{ name: "roam_make_widget", arguments: { name: "ok", html: "<p>x</p>", open: "yes" } },
			{ name: "roam_make_widget", arguments: { name: "ok", html: "<p>x</p>", unknown: 1 } },
			{ name: "roam_write_widget", arguments: { widget: "w-1", html: "" } },
			{ name: "roam_write_widget", arguments: { widget: "w-1", html: "<p>x</p>", extra: true } },
			{ name: "roam_edit_widget", arguments: { widget: "w-1", edits: [] } },
			{ name: "roam_edit_widget", arguments: { widget: "w-1", edits: [{ old: "", new: "b" }] } },
			{ name: "roam_edit_widget", arguments: { widget: "w-1", edits: [{ old: "a", new: 123 }] } },
			{ name: "roam_edit_widget", arguments: { widget: "w-1", edits: [{ old: "a", new: "b", extra: 1 }] } },
			{ name: "roam_change_widget_state", arguments: { widget: "w-1", ops: [] } },
			{ name: "roam_change_widget_state", arguments: { widget: "w-1", ops: "not-array" } },
			{ name: "roam_open_widget", arguments: { widget: "" } },
			{ name: "roam_delete_widget", arguments: { widget: "w-1" } },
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
			const text = (res.json?.result?.content as [{ text: string }])[0].text;
			if (badCases[i]!.name !== "roam_delete_widget") {
				assert.match(text, /Expected arguments:/, `case ${i} (${badCases[i]!.name}) should include schema hint`);
			}
		}
		assert.equal(hostCalls, 0);
	});
});
