import fs from "node:fs";

/** The plugin version. `package.json` is the single source; releases check the rest against it. */
export const VERSION: string = readPackageVersion(new URL("../package.json", import.meta.url));

function readPackageVersion(manifest: URL): string {
  const { version } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { version?: unknown };
  if (typeof version !== "string" || version === "") {
    throw new Error(`No "version" in ${manifest.pathname}`);
  }
  return version;
}
