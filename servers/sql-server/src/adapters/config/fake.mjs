const toBytes = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");

export function createFakeConfigSource(
  initial,
  { path = "fake-config.json", mtimeMs = 1_000 } = {},
) {
  let bytes = toBytes(initial);
  let markers = { mtimeMs, ctimeMs: mtimeMs, size: bytes.length };
  const listeners = new Set();
  const counts = { reads: 0, stats: 0, replaces: 0 };
  const store = (next, given) => {
    bytes = Buffer.from(next);
    markers =
      given === undefined
        ? { mtimeMs: markers.mtimeMs + 1_000, ctimeMs: markers.ctimeMs + 1_000, size: bytes.length }
        : { size: bytes.length, ...given };
  };
  return {
    path,
    counts,
    read() {
      counts.reads += 1;
      return Uint8Array.from(bytes);
    },
    stat() {
      counts.stats += 1;
      return { ...markers };
    },
    watch(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    replace(next) {
      counts.replaces += 1;
      store(next);
    },
    set: (value, given) => store(toBytes(value), given),
    text: () => bytes.toString("utf8"),
    watchers: () => listeners.size,
  };
}
