import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

// The component runner loads the plugin as an external repository. Stage just its files so Pi Roam's
// published API lives outside that repository, even when npm installed Pi Roam inside this checkout.
const root = join(import.meta.dirname, "..");
const stage = await mkdtemp(join(root, "node_modules", "antigravity-page-test-"));
try {
	const sourceFiles = (await readdir(root)).filter((name) => /\.(?:tsx?|css)$/.test(name));
	const entries = [...sourceFiles, "acp", "provider", "test", "package.json", "plugin.json"];
	await Promise.all(entries.map((name) => cp(join(root, name), join(stage, name), { recursive: true })));
	const child = spawn(
		process.execPath,
		[
			"--disable-warning=ExperimentalWarning",
			"--import",
			"@earendil-works/pi-roam/v1/testing/register",
			"--test",
			"--test-timeout=120000",
			"--test-force-exit",
			...process.argv.slice(2),
			"test/*.test.tsx",
		],
		{ cwd: stage, stdio: "inherit" },
	);
	const [code] = await once(child, "exit");
	process.exitCode = code ?? 1;
} finally {
	await rm(stage, { recursive: true, force: true });
}
