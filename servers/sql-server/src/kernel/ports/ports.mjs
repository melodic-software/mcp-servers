export const PORTS = Object.freeze({
  driver: Object.freeze(["open"]),
  secret: Object.freeze(["resolve", "describe"]),
  identity: Object.freeze(["authFor", "principalKey"]),
  clock: Object.freeze(["setTimeout", "clearTimeout", "now", "monotonic"]),
  config: Object.freeze(["read", "stat", "watch", "replace"]),
  audit: Object.freeze(["pending", "outcome"]),
  stats: Object.freeze(["record"]),
});

export const DRIVER_CONNECTION = Object.freeze(["runBatch", "cancel", "reset", "close", "broken"]);
