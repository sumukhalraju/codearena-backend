import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

for (const language of ["c", "cpp", "python", "javascript"]) {
  const dockerfile = resolve(backendRoot, "sandbox", "images", `${language}.Dockerfile`);
  const result = spawnSync("docker", ["build", "--tag", `codearena-lang-${language}`, "--file", dockerfile, backendRoot], {
    cwd: backendRoot,
    stdio: "inherit",
  });

  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
