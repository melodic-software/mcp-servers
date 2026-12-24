import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const linesOf = (file) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

export const symlinkFs = (linked) => ({
  ...fsp,
  lstat: async (path) => (linked(String(path)) ? { isSymbolicLink: () => true } : fsp.lstat(path)),
});

export function trackedTempDirs(prefix) {
  const dirs = [];
  return {
    tempDir(purpose) {
      const dir = mkdtempSync(join(tmpdir(), `${prefix}-${purpose}-`));
      dirs.push(dir);
      return dir;
    },
    removeAll() {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}
