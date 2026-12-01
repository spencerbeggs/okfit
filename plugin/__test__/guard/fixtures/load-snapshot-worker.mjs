// Runs loadSnapshot once and prints the root paths as JSON. Loaded with `node --import tsx`.
import { loadSnapshot } from "../../../src/guard/cache.ts";

const [projectDir, cacheDir, contextJson] = process.argv.slice(2);
const snapshot = loadSnapshot(projectDir, { cacheDir, context: () => JSON.parse(contextJson) });
process.stdout.write(JSON.stringify(snapshot?.envelope.roots.map((r) => r.path) ?? null));
