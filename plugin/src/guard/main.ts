import { stdin, stdout } from "node:process";

// Stub: Task 2 onward fills this in. Reads the hook request and allows it.
for await (const _chunk of stdin) {
	// drain stdin
}
stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
