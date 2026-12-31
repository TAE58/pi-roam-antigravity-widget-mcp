import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export async function server() {
	const profile = await mkdtemp(join(tmpdir(), "agy-settings-page-"));
	return {
		env: {
			AGY_BIN: fileURLToPath(new URL("./fake-agy.mjs", import.meta.url)),
			ANTIGRAVITY_ACP_PROFILE_DIR: profile,
			ANTIGRAVITY_ACP_SKIP_STARTUP_PROBE: "1",
			FAKE_AGY_REQUIRE_LOGIN_FILE: "1",
		},
		close: () => rm(profile, { recursive: true, force: true }),
	};
}
