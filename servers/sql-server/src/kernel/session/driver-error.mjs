export class DriverError extends Error {
  constructor(message, { kind, number, transient = false, code, closed }) {
    super(message);
    this.name = "DriverError";
    this.kind = kind;
    this.number = number;
    this.transient = transient;
    if (code !== undefined) this.code = code;
    if (closed !== undefined) this.closed = closed;
  }
}
