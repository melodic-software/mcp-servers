import { isAbsolute, relative, sep, win32 } from "node:path";

const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

export const foldPath = (path) => (FOLDS_CASE ? path.toLowerCase() : path);

export function isInside(child, dir) {
  const rel = relative(dir, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export const ownedPrivately = (stats) =>
  process.platform === "win32" || (stats.uid === process.getuid?.() && (stats.mode & 0o077) === 0);

export const isRootedWindowsPath = (target) =>
  win32.isAbsolute(target) && !/^[\\/](?![\\/])/.test(target);

export function system32Path(env) {
  const name = Object.keys(env).find((key) => key.toUpperCase() === "SYSTEMROOT");
  const root = name === undefined ? undefined : env[name];
  return typeof root === "string" && isRootedWindowsPath(root)
    ? win32.join(root, "System32")
    : undefined;
}
