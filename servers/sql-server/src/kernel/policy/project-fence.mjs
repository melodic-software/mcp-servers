import { ToolInputError } from "./refusals.mjs";

export function resolveFences(config, resolve) {
  const fences = new Map();
  for (const [name, entry] of Object.entries(config.environments)) {
    const listed = entry.allowedProjectRoots ?? config.allowedProjectRoots;
    if (listed === undefined) continue;
    const resolved = listed.map((root) => resolve?.(root));
    fences.set(
      name,
      Object.freeze({
        roots: Object.freeze(
          resolved.filter((root) => root !== undefined).map((root) => root.path),
        ),
        unresolved: Object.freeze(
          resolved.flatMap((root, index) => (Object.is(root?.real, false) ? [index + 1] : [])),
        ),
        count: listed.length,
      }),
    );
  }
  return fences;
}

export function fenceRefusal(environment, fence, inside) {
  if (fence === undefined) return undefined;
  const refuse = (why) =>
    new ToolInputError(`${why}, so nothing was sent`, { code: "project-not-allowed", environment });
  if (fence.roots.length === 0) {
    return refuse(
      `none of the ${fence.count} allowedProjectRoots environment ${environment} lists can be compared on this machine, so it refuses every call`,
    );
  }
  const verdict = inside?.(fence.roots);
  if (Object.is(verdict?.allowed, true)) return undefined;
  const where =
    verdict?.projectDir === undefined
      ? "the project directory"
      : `the project directory ${verdict.projectDir}`;
  return refuse(
    `${where} is not inside any of the ${fence.count} allowedProjectRoots environment ${environment} lists`,
  );
}

export function anyFenceRefusal(fences, inside) {
  for (const [environment, fence] of fences) {
    const refusal = fenceRefusal(environment, fence, inside);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}
