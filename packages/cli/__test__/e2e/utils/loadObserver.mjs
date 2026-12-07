// A test-owned `node --import` preload: appends the URL of every module the process loads to the file named by
// OKFIT_TEST_LOAD_LOG, one per line, so a test can tell which modules a run of the built bin loaded. It changes nothing
// else: every load passes through to the next hook unchanged.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const log = process.env.OKFIT_TEST_LOAD_LOG;

if (log) {
	registerHooks({
		load(url, context, nextLoad) {
			appendFileSync(log, `${url}\n`);
			return nextLoad(url, context);
		},
	});
}
