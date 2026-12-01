import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = fileURLToPath(new URL("../..", import.meta.url));
const bundle = join(pluginDir, "hooks", "pre-tool-use", "guard.mjs");
const sourceDir = join(pluginDir, "src", "guard");
const lock = join(tmpdir(), "okfit-guard-bundle-build.lock");

const newestSource = (): number =>
	Math.max(...readdirSync(sourceDir).map((name) => statSync(join(sourceDir, name)).mtimeMs));

const isStale = (): boolean => {
	try {
		return statSync(bundle).mtimeMs < newestSource();
	} catch {
		return true;
	}
};

const sleep = (ms: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Builds the guard bundle when it is missing or older than the newest file under src/guard. A lock directory
 * (`mkdir` is atomic) keeps two test processes from building at once, and every caller takes it, so none reads
 * the bundle while another writes it.
 */
export const ensureGuardBundle = (): void => {
	const deadline = Date.now() + 110_000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch {
			// A lock older than the build timeout belongs to a process that died.
			try {
				if (Date.now() - statSync(lock).mtimeMs > 150_000) rmSync(lock, { recursive: true, force: true });
			} catch {
				// released between the two calls
			}
			if (Date.now() > deadline) throw new Error(`timed out waiting for the bundle build lock ${lock}`);
			sleep(200);
		}
	}
	try {
		if (isStale()) {
			execFileSync("pnpm", ["--filter", "@okfit/ai-plugins", "build:hooks"], {
				cwd: pluginDir,
				env: { ...process.env, NODE_OPTIONS: "" },
				stdio: "pipe",
			});
		}
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
};
