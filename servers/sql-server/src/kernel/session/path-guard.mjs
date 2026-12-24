import { isAbsolute, relative, sep, win32 } from "node:path";

const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

export const foldPath = (path) => (FOLDS_CASE ? path.toLowerCase() : path);

export function isInside(child, dir) {
  const rel = relative(dir, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export const ownedPrivately = (stats) =>
  process.platform === "win32" || (stats.uid === process.getuid?.() && (stats.mode & 0o077) === 0);

export class PathRefusal extends Error {
  constructor(causeClass, cause) {
    super(causeClass, cause === undefined ? undefined : { cause });
    this.causeClass = causeClass;
  }
}

export async function assertOutsideRoots(fs, dir, roots) {
  const resolved = async (path) => {
    try {
      return foldPath(await fs.realpath(path));
    } catch (error) {
      throw new PathRefusal("unresolvable path", error);
    }
  };
  const real = await resolved(dir);
  for (const root of roots) {
    if (isInside(real, await resolved(root))) throw new PathRefusal("inside a refused root");
  }
}

export async function ensurePrivateDir(fs, path) {
  const created = await fs.mkdir(path, { mode: 0o700 }).then(
    () => true,
    (error) => {
      if (error?.code === "EEXIST") return false;
      throw error;
    },
  );
  const stats = await fs.lstat(path);
  if (stats.isSymbolicLink()) throw new PathRefusal("symbolic link");
  if (!stats.isDirectory() || !ownedPrivately(stats)) {
    const cause = new Error(`${path} is not a directory only this user can reach`);
    throw new PathRefusal("protect failed", cause);
  }
  return created;
}

export async function assertNotLink(fs, path) {
  const stats = await fs.lstat(path).catch((error) => {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  });
  if (stats?.isSymbolicLink()) throw new PathRefusal("symbolic link");
}

export const isRootedWindowsPath = (target) =>
  win32.isAbsolute(target) && !/^[\\/](?![\\/])/.test(target);

export function system32Path(env) {
  const name = Object.keys(env).find((key) => key.toUpperCase() === "SYSTEMROOT");
  const root = name === undefined ? undefined : env[name];
  return typeof root === "string" && isRootedWindowsPath(root)
    ? win32.join(root, "System32")
    : undefined;
}
