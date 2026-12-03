import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const targets = ["bin", "src", "test", "scripts"]
  .flatMap((dir) => fs.readdirSync(path.join(root, dir)).map((file) => path.join(dir, file)))
  .filter((file) => file.endsWith(".js") || file.endsWith(".mjs"));

let failed = false;
for (const file of targets) {
  const result = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
  if (result.status !== 0) {
    failed = true;
    process.stderr.write(file + ": " + (result.stderr || "").trim() + "\n");
  }
}
process.stdout.write("checked " + targets.length + " files\n");
process.exit(failed ? 1 : 0);
