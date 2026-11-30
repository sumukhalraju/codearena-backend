import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConstantsFile } from "./round.js";

const here = dirname(fileURLToPath(import.meta.url));

export function loadConstants(from: string = join(here, "../../../contracts/constants.json")): ConstantsFile {
  return JSON.parse(readFileSync(from, "utf8")) as ConstantsFile;
}
