import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { Rolldown } from "tsdown";
import { defineConfig } from "tsdown";

const MAX_BYTES = 512000;

interface Inlined {
	readonly name: string;
	readonly version: string;
	readonly license: string;
	readonly text: string | undefined;
}

/** The installed package a module id belongs to: the nearest package.json with a name and version, under node_modules. */
const packageOf = (id: string): Inlined | undefined => {
	if (!id.includes(`${sep}node_modules${sep}`)) return undefined;
	for (let dir = dirname(id); dir.includes(`${sep}node_modules${sep}`); dir = dirname(dir)) {
		const manifest = join(dir, "package.json");
		if (!existsSync(manifest)) continue;
		const json = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string; license?: unknown };
		if (typeof json.name !== "string" || typeof json.version !== "string") continue;
		const file = readdirSync(dir).find((entry) => /^(licen[cs]e|copying)(\..*)?$/i.test(entry));
		return {
			name: json.name,
			version: json.version,
			license: typeof json.license === "string" ? json.license : "UNKNOWN",
			text: file === undefined ? undefined : readFileSync(join(dir, file), "utf8").trim(),
		};
	}
	return undefined;
};

/**
 * Emits `<name>.mjs.LICENSES.txt` beside a bundle: the name, version, licence and licence text of every third-party
 * package inlined into it, so the notices those licences require travel with the code.
 */
const thirdPartyLicenses = (name: string): Rolldown.Plugin => ({
	name: "okfit-third-party-licenses",
	generateBundle(_options, bundle) {
		const found = new Map<string, Inlined>();
		for (const output of Object.values(bundle)) {
			if (output.type !== "chunk") continue;
			for (const id of Object.keys(output.modules)) {
				const pkg = packageOf(id);
				if (pkg !== undefined) found.set(`${pkg.name}@${pkg.version}`, pkg);
			}
		}
		const sections = [...found.values()]
			.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
			.map((pkg) =>
				[
					`${pkg.name}@${pkg.version} (${pkg.license})`,
					pkg.text ?? "No licence file was shipped with this package.",
				].join("\n\n"),
			);
		this.emitFile({
			type: "asset",
			fileName: `${name}.mjs.LICENSES.txt`,
			source: `Licences of the third-party packages bundled into ${name}.mjs. okfit's own code is under okfit's licence.\n\n${sections.join(`\n\n${"-".repeat(72)}\n\n`)}\n`,
		});
	},
});

/**
 * Where the bundles are written: under the plugin root by default. The test helper sets OKFIT_HOOKS_OUT to a private
 * directory and moves each file into place with a rename, so a reader never sees a half-written bundle.
 */
const outRoot = process.env.OKFIT_HOOKS_OUT ?? ".";

/** One self-contained bundle per hook script: every dependency inlined, one file, at most MAX_BYTES. */
const hookBundle = (name: string, entry: string, dir: string) => {
	const outDir = join(outRoot, dir);
	return {
		entry: { [name]: entry },
		format: "esm" as const,
		platform: "node" as const,
		target: "node24",
		outDir,
		clean: false,
		dts: false,
		sourcemap: false,
		noExternal: [/.*/],
		plugins: [thirdPartyLicenses(name)],
		// JSDoc is for readers of the source, not of the bundle: dropping it keeps each hook well under MAX_BYTES.
		// License and annotation comments stay.
		outputOptions: { codeSplitting: false, comments: { legal: true, annotation: true, jsdoc: false } },
		hooks: {
			"build:done": () => {
				const file = join(outDir, `${name}.mjs`);
				const size = statSync(file).size;
				if (size > MAX_BYTES) throw new Error(`okfit: ${file} is ${size} bytes, over the ${MAX_BYTES} byte limit`);
			},
		},
	};
};

export default defineConfig([
	hookBundle("guard", "src/guard/main.ts", "hooks/pre-tool-use"),
	hookBundle("write-targets", "src/validate/write-targets.ts", "hooks/post-tool-use"),
	hookBundle("remind", "src/stop/main.ts", "hooks/stop"),
	hookBundle("settle", "src/settle-monitor/main.ts", "monitors"),
]);
