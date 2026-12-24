import { ToolInputError } from "./refusals.mjs";

export function acceptClient({ environment, acceptedClients }, client, kind, detail = "") {
  if (acceptedClients === undefined || (client !== undefined && acceptedClients.includes(client)))
    return;
  throw new ToolInputError(
    `environment ${environment} takes ${kind}s only from the clients its acceptedClients lists${detail}`,
    { code: "client-not-accepted", environment },
  );
}

export function requireAudit({ environment, local }, audit, kind) {
  if (audit !== undefined || local) return;
  throw new ToolInputError(
    `environment ${environment} does not declare local true, so its ${kind}s need an audit directory (audit.dir), and the config names none`,
    { code: "audit-unavailable", environment },
  );
}

export async function openRecord(audit, fields, kind) {
  if (audit === undefined) return undefined;
  try {
    return (await audit.pending(fields)).id;
  } catch (error) {
    const pendingId = error?.pendingId;
    if (pendingId !== undefined)
      await audit.outcome({ pendingId, outcome: "failed-before-send" }).catch(() => {});
    throw new ToolInputError(
      `the audit sink could not record the ${kind}, so nothing was sent: ${error?.message ?? "unknown failure"}`,
      { code: "audit-unavailable", environment: fields.environment },
    );
  }
}

export async function closeRecord(audit, pendingId, fields) {
  if (audit === undefined) return true;
  try {
    await audit.outcome({ pendingId, ...fields });
    return true;
  } catch {
    return false;
  }
}
