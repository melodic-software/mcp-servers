import { redactBeforeImageRows } from "../../kernel/policy/redactor.mjs";
import { AuditUnavailableError, beforeImageRecord } from "../../kernel/ports/audit-record.mjs";

export function createFakeAuditSink({
  pendingFault,
  outcomeFault = false,
  beforeImages = false,
  beforeImageFault = false,
  redact = (text) => text,
} = {}) {
  const events = [];
  let sequence = 0;
  const sink = {
    events,
    async pending(record) {
      if (pendingFault === "write") throw new AuditUnavailableError("write failed", "fake");
      sequence += 1;
      const id = `pending-${sequence}`;
      events.push({ type: "pending", id, ...record });
      if (pendingFault === "fsync")
        throw new AuditUnavailableError("fsync failed", "fake", { pendingId: id });
      return { id };
    },
    async outcome(record) {
      if (outcomeFault) throw new AuditUnavailableError("write failed", "fake");
      events.push({ type: "outcome", ...record });
    },
    async textDropped(record) {
      events.push({ type: "text-dropped", ...record });
    },
    async unresolved() {
      const closed = new Set(
        events.filter(({ type }) => type === "outcome").map(({ pendingId }) => pendingId),
      );
      const records = events
        .filter(({ type, id }) => type === "pending" && !closed.has(id))
        .map(({ environment, id }) => ({ environment, id, time: "1970-01-01T00:00:00.000Z" }));
      return { records, corruptLines: 0 };
    },
  };
  if (beforeImages || beforeImageFault) {
    sink.beforeImage = async (record) => {
      const fields = beforeImageRecord(record);
      if (beforeImageFault) throw new AuditUnavailableError("write failed", "fake");
      const rows = redactBeforeImageRows(fields.columns, fields.rows, redact);
      const file = `before-images/before-1970-01-01-${fields.pendingId}.json`;
      events.push({ type: "before-image", file, ...fields, rows, rowCount: rows.length });
      return { file, rowCount: rows.length };
    };
    sink.pruneBeforeImages = async () => ({ removed: 0 });
  }
  return sink;
}
