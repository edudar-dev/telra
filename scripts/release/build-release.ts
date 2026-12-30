import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Release {
  /** Plugin zip holding exactly `package.json` and its `files`, as committed at HEAD. */
  archive: string;
  /** `SHA256SUMS.txt` covering the archive. */
  checksums: string;
  /** `marketplace.json` users add to Antigravity; pins the archive by checksum. */
  catalog: string;
}

interface PackageManifest {
  name: string;
  version: string;
  description: string;
  files: string[];
  repository: { url: string };
}

export function buildRelease(rootDir: string, outDir: string): Release {
  // The manifest comes from HEAD like the archive, so their versions cannot differ.
  const pkg = JSON.parse(
    execFileSync("git", ["show", "HEAD:package.json"], { cwd: rootDir, encoding: "utf8" }),
  ) as PackageManifest;
  const archiveName = `${pkg.name}-${pkg.version}.zip`;
  const release: Release = {
    archive: path.resolve(outDir, archiveName),
    checksums: path.resolve(outDir, "SHA256SUMS.txt"),
    catalog: path.resolve(outDir, "marketplace.json"),
  };
  fs.mkdirSync(outDir, { recursive: true });

  // git archive keeps the executable bit and yields the same bytes for the same commit.
  const paths = ["package.json", ...pkg.files.map((file) => file.replace(/\/$/, ""))];
  execFileSync(
    "git",
    ["archive", "--format=zip", `--output=${release.archive}`, "HEAD", "--", ...paths],
    { cwd: rootDir },
  );

  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(release.archive)).digest("hex");
  fs.writeFileSync(release.checksums, `${sha256}  ${archiveName}\n`);

  const repository = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
  const catalog = {
    name: pkg.name,
    plugins: [
      {
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        source: {
          source: "url",
          url: `${repository}/releases/download/v${pkg.version}/${archiveName}`,
          sha256,
        },
      },
    ],
  };
  fs.writeFileSync(release.catalog, `${JSON.stringify(catalog, null, 2)}\n`);
  return release;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const release = buildRelease(root, process.argv[2] ?? path.join(root, "dist"));
  for (const file of Object.values(release)) console.log(file);
}
