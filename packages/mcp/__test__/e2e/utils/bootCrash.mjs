// A test-only preload (`node --import <this file> <bin>`): raises one uncaught
// exception in the boot window of the MCP server, after its telemetry layer
// is built and its first spans have ended, and before the server is "connected".
//
// The guard's own `injectCrash` cannot reach this window: `load:` fires before
// `load` runs (no `beforeExit` is registered yet) and `connected:` fires after the
// server is connected, where the `exitBeforeConnect` policy only logs. The
// first touch of stdin is the server starting to read its input. It runs just
// before `McpStdio.launch` reports "ready", so a crash raised on the next tick
// lands while the guard still counts the server as not connected.
const stdin = process.stdin;
let armed = true;
for (const name of ["on", "once", "addListener", "resume", "pipe", "read"]) {
	const original = stdin[name];
	stdin[name] = function (...args) {
		if (armed) {
			armed = false;
			process.nextTick(() => {
				throw new Error("[boot crash]");
			});
		}
		return original.apply(this, args);
	};
}
