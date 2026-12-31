// Page tests for Antigravity Settings against the plugin's server and a local fake agy CLI.
// roam-test: server test/config-settings-fixture.ts

import assert from "node:assert/strict";
import { it } from "node:test";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { AntigravityGlobalSettings, CONFIG_READ } from "../config-settings.tsx";
import { type AntigravityConfigId, AntigravityConfigKind } from "../contract.ts";

function SettingsHarness({ workspace, thing }: { workspace: WorkspaceId; thing: AntigravityConfigId }) {
	const hold = useThing(AntigravityConfigKind, workspace, thing, CONFIG_READ);
	if (hold.kind !== "ready") return null;
	return (
		<AntigravityGlobalSettings
			held={hold.held}
			kept={null}
			readOnly={false}
			route={{ kind: "thing", workspace, thing } as never}
			thing={thing}
			workspace={workspace}
		/>
	);
}

async function openSettings() {
	const page = await componentPage({ as: "owner" });
	const thing = await page.make(AntigravityConfigKind, { name: "Antigravity", input: {} });
	page.render(<SettingsHarness workspace={page.team} thing={thing} />);
	return page;
}

async function findElement<T extends Element>(selector: string): Promise<T> {
	return waitFor(() => {
		const element = document.querySelector<T>(selector);
		assert.ok(element, `Expected ${selector}`);
		return element;
	});
}

async function signIn(page: ComponentPage) {
	await page.user.click(await findElement<HTMLButtonElement>("[data-antigravity-start-login]"));
	const codeInput = await findElement<HTMLInputElement>("[data-antigravity-login-code]");
	await page.user.type(codeInput, "VALID_CODE_42");
	await page.user.click(await findElement<HTMLButtonElement>("[data-antigravity-submit-login]"));
	await findElement('[data-antigravity-config-status="ready"]');
}

it("starts Google sign-in and submits an authorization code from Settings", async () => {
	const page = await openSettings();
	await signIn(page);
	assert.equal(page.calls.log.filter(({ method }) => method === "startLogin").length, 1);
	assert.deepEqual(page.calls.log.find(({ method }) => method === "submitLoginCode")?.args, [
		{ code: "VALID_CODE_42" },
	]);
});

it("renders Settings without a quota card when plan usage is enabled", async () => {
	const page = await openSettings();
	await signIn(page);
	const usage = await page.screen.findByRole("switch", { name: "Show plan usage" });
	await page.user.click(usage);
	await page.user.click(await page.screen.findByRole("button", { name: "Save & test" }));
	await page.loaded();
	await findElement('[data-antigravity-config-status="ready"]');
	assert.equal(usage.getAttribute("aria-checked"), "true");
	assert.equal(document.querySelector("[data-antigravity-usage-section]"), null);
});
