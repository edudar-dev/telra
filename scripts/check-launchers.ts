import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CONFIG_FILES = ["mcp_config.json", "hooks.json"] as const;
const BIN_DIR = "bin";

for (const cfg of CONFIG_FILES) {
  const text = fs.readFileSync(cfg, "utf8");
  if (/\bbash\b/i.test(text)) {
    throw new Error(`${cfg} must not invoke bash`);
  }
}

const entries = fs.readdirSync(BIN_DIR).sort();
if (entries.length === 0) {
  throw new Error(`No launchers found in ${BIN_DIR}/`);
}

for (const name of entries) {
  const full = path.join(BIN_DIR, name);
  const content = fs.readFileSync(full, "utf8");
  if (/\bbash\b/i.test(content)) {
    throw new Error(`${full} must not invoke bash`);
  }
  if (name.endsWith(".cmd")) {
    if (!/\bnode\b/i.test(content)) {
      throw new Error(`${full} must invoke node`);
    }
    continue;
  }
  fs.accessSync(full, fs.constants.X_OK);
  if (content.includes("\r")) {
    throw new Error(`${full} must use LF line endings`);
  }
  if (!content.startsWith("#!/usr/bin/env node\n")) {
    throw new Error(`${full} must start with #!/usr/bin/env node`);
  }
  execFileSync(process.execPath, ["--check", full], { stdio: "inherit" });
}
