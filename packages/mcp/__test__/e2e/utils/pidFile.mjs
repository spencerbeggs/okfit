// A test-owned `node --import` preload: writes the process id to the file named by OKFIT_TEST_PID_FILE, so a test can
// send the built bin a signal (`McpProcess` has no way to). It changes nothing else.
import { writeFileSync } from "node:fs";

const file = process.env.OKFIT_TEST_PID_FILE;

if (file) {
	writeFileSync(file, String(process.pid));
}
