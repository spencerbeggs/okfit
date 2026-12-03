import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = join(pluginDir, "..");
const lock = join(tmpdir(), "okfit-hook-bundle-build.lock");

/** Each bundle, by its path under the plugin root. */
const BUNDLES: ReadonlyArray<string> = [
	join("hooks", "pre-tool-use", "guard.mjs"),
	join("hooks", "post-tool-use", "write-targets.mjs"),
	join("hooks", "stop", "remind.mjs"),
	join("monitors", "settle.mjs"),
];

/**
 * What a bundle is built from: every file under src (the guard and the modules it shares), the tsdown config, the
 * plugin's manifest (its dependency ranges) and the lockfile (the versions those ranges resolved to).
 */
export const BUNDLE_INPUTS: ReadonlyArray<string> = [
	join(pluginDir, "src"),
	join(pluginDir, "tsdown.config.ts"),
	join(pluginDir, "package.json"),
	join(repoRoot, "pnpm-lock.yaml"),
];

/** The newest modification time of a file, or of every file beneath a directory; 0 when it does not exist. */
const newest = (path: string): number => {
	try {
		const info = statSync(path);
		if (!info.isDirectory()) return info.mtimeMs;
		return Math.max(0, ...readdirSync(path).map((name) => newest(join(path, name))));
	} catch {
		return 0;
	}
};

/** Whether any bundle is missing or older than the newest input. */
export const isStale = (bundles: ReadonlyArray<string>, inputs: ReadonlyArray<string>): boolean => {
	let oldest = Number.POSITIVE_INFINITY;
	for (const bundle of bundles) {
		try {
			oldest = Math.min(oldest, statSync(bundle).mtimeMs);
		} catch {
			return true;
		}
	}
	return Math.max(0, ...inputs.map(newest)) > oldest;
};

const sleep = (ms: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Builds into a private directory and renames each bundle into place. A rename is atomic, so a reader sees the old
 * bundle or the new one, never part of one, and two builds that overlap each leave a whole bundle.
 */
const build = (): void => {
	const cache = join(pluginDir, "node_modules", ".cache");
	mkdirSync(cache, { recursive: true });
	const out = mkdtempSync(join(cache, "okfit-hook-build-"));
	try {
		execFileSync("pnpm", ["--filter", "@okfit/ai-plugins", "build:hooks"], {
			cwd: pluginDir,
			env: { ...process.env, NODE_OPTIONS: "", OKFIT_HOOKS_OUT: out },
			stdio: "pipe",
		});
		for (const bundle of BUNDLES) renameSync(join(out, bundle), join(pluginDir, bundle));
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
};

/**
 * Builds the hook bundles when one is missing or older than an input. The lock directory (`mkdir` is atomic) only
 * saves a second process from building the same bundles: a lock left by a process that died is cleared after the
 * build timeout, and if two builds then overlap, each still publishes whole bundles by rename.
 */
export const ensureHookBundles = (): void => {
	const bundles = BUNDLES.map((bundle) => join(pluginDir, bundle));
	if (!isStale(bundles, BUNDLE_INPUTS)) return;
	const deadline = Date.now() + 110_000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch {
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
		if (isStale(bundles, BUNDLE_INPUTS)) build();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
};
