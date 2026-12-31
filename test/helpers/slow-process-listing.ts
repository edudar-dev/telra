// Preloaded into a stdio server to stand in for a loaded Windows runner, where listing
// processes can take longer than 10 s. A listing allowed less than that fails at once, as
// a timed out one does, so no test has to wait it out.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const SIMULATED_LISTING_MS = 15_000;

const realExecFile = childProcess.execFile;
const realListing = promisify(realExecFile);

// Node defines its promisified form as fixed, so the whole function is replaced.
childProcess.execFile = Object.assign(realExecFile.bind(childProcess), {
  [promisify.custom]: (file: string, args: string[], options: { timeout: number }) =>
    options.timeout < SIMULATED_LISTING_MS
      ? Promise.reject(new Error(`${file} timed out`))
      : realListing(file, args, options),
}) as unknown as typeof realExecFile;
syncBuiltinESMExports();
