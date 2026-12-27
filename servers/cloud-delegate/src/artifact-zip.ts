import { inflateRawSync } from "node:zlib";

import { CloudDelegateError } from "./errors.ts";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

const EOCD_MIN_SIZE = 22;
const MAX_EOCD_COMMENT_BYTES = 65_535;
const CENTRAL_DIR_FIXED_SIZE = 46;
const LOCAL_HEADER_FIXED_SIZE = 30;

const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;
const ZIP64_SENTINEL = 0xffffffff;

export const MAX_ARTIFACT_ZIP_BYTES = 10 * 1024 * 1024;
const MAX_ARTIFACT_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_ARTIFACT_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ARTIFACT_ZIP_ENTRIES = 64;
const MAX_CENTRAL_DIR_RECORDS = 512;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UNSAFE_ENTRY_CHARS = /[\0\r\n]/;

function hasZipSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

function hasTruncatedPkPrefix(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

function decodeRawSingleFileArtifact(
  bytes: Uint8Array,
  artifactName: string,
  requestedEntry: string | undefined,
  maxEntryBytes: number,
): string {
  if (hasTruncatedPkPrefix(bytes)) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: truncated or corrupt PK archive header.",
    );
  }
  if (bytes.byteLength > maxEntryBytes) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Raw artifact size (${bytes.byteLength} bytes) exceeds limit (${maxEntryBytes} bytes).`,
    );
  }
  if (bytes.includes(0)) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Refusing binary raw artifact payload containing NUL bytes.",
    );
  }
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Refusing raw artifact payload: content is not valid UTF-8 text.",
    );
  }
  if (requestedEntry !== undefined && requestedEntry.trim() !== "") {
    const safeReq = normalizeSafeZipEntryPath(requestedEntry.trim());
    if (safeReq === null) {
      throw new CloudDelegateError(
        "USAGE",
        `Invalid artifact entry path "${requestedEntry}".`,
        "Entry paths must be relative POSIX paths without '..' segments or drive prefixes.",
      );
    }
    const safeName = normalizeSafeZipEntryPath(artifactName.trim());
    if (safeName !== safeReq) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Artifact entry "${safeReq}" not found in single-file artifact.`,
        safeName === null ? undefined : `Available entry: ${safeName}`,
      );
    }
  }
  return text;
}

export interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

export interface ExtractZipLimits {
  readonly maxArchiveBytes?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
}

interface CentralDirectory {
  readonly entryCount: number;
  readonly start: number;
  readonly end: number;
}

interface CentralDirectoryRecord {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] ?? 0) |
      ((buf[offset + 1] ?? 0) << 8) |
      ((buf[offset + 2] ?? 0) << 16) |
      ((buf[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

export function normalizeSafeZipEntryPath(rawPath: string): string | null {
  if (rawPath === "" || UNSAFE_ENTRY_CHARS.test(rawPath)) return null;
  const replaced = rawPath.replaceAll("\\", "/");
  if (replaced.startsWith("/") || /^[A-Za-z]:/.test(replaced)) return null;
  const trimmed = replaced.replace(/^\.\//, "");
  if (trimmed === "" || trimmed.endsWith("/")) return null;
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return null;
  }
  return segments.join("/");
}

function findEocd(buf: Uint8Array): number {
  if (buf.length < EOCD_MIN_SIZE) return -1;
  const minOffset = Math.max(0, buf.length - EOCD_MIN_SIZE - MAX_EOCD_COMMENT_BYTES);
  for (let i = buf.length - EOCD_MIN_SIZE; i >= minOffset; i -= 1) {
    if (readUint32LE(buf, i) === EOCD_SIGNATURE) {
      const commentLen = readUint16LE(buf, i + 20);
      if (i + EOCD_MIN_SIZE + commentLen === buf.length) return i;
    }
  }
  return -1;
}

function readCentralDirectory(buf: Uint8Array, maxRecords: number): CentralDirectory {
  const eocdOffset = findEocd(buf);
  if (eocdOffset < 0) {
    throw new CloudDelegateError("UPSTREAM_FAILED", "Invalid artifact ZIP: EOCD header not found.");
  }
  const entryCount = readUint16LE(buf, eocdOffset + 10);
  if (entryCount > maxRecords) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Artifact ZIP entry count ${entryCount} exceeds maximum ${maxRecords}.`,
    );
  }
  const start = readUint32LE(buf, eocdOffset + 16);
  const end = start + readUint32LE(buf, eocdOffset + 12);
  if (end > eocdOffset) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: central directory out of bounds.",
    );
  }
  return { entryCount, start, end };
}

function* iterCentralDirectory(
  buf: Uint8Array,
  directory: CentralDirectory,
): Generator<CentralDirectoryRecord> {
  let cursor = directory.start;
  for (let i = 0; i < directory.entryCount; i += 1) {
    const nameStart = cursor + CENTRAL_DIR_FIXED_SIZE;
    if (nameStart > directory.end) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        "Invalid artifact ZIP: truncated central directory record.",
      );
    }
    if (readUint32LE(buf, cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        "Invalid artifact ZIP: corrupt central directory record.",
      );
    }
    const nameEnd = nameStart + readUint16LE(buf, cursor + 28);
    const extraLen = readUint16LE(buf, cursor + 30);
    const commentLen = readUint16LE(buf, cursor + 32);
    const nextCursor = nameEnd + extraLen + commentLen;
    if (nextCursor > directory.end) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        "Invalid artifact ZIP: central directory entry extends past directory end.",
      );
    }
    const compressedSize = readUint32LE(buf, cursor + 20);
    const uncompressedSize = readUint32LE(buf, cursor + 24);
    const localHeaderOffset = readUint32LE(buf, cursor + 42);
    if (
      compressedSize === ZIP64_SENTINEL ||
      uncompressedSize === ZIP64_SENTINEL ||
      localHeaderOffset === ZIP64_SENTINEL
    ) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        "Artifact ZIP uses unsupported ZIP64 64-bit entry sizes.",
      );
    }
    yield {
      name: UTF8_DECODER.decode(buf.subarray(nameStart, nameEnd)),
      method: readUint16LE(buf, cursor + 10),
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    };
    cursor = nextCursor;
  }
}

function readCompressedPayload(
  buf: Uint8Array,
  record: CentralDirectoryRecord,
  directory: CentralDirectory,
  localOffsets: Set<number>,
  ranges: [number, number][],
): Uint8Array {
  const offset = record.localHeaderOffset;
  if (offset + LOCAL_HEADER_FIXED_SIZE > directory.start) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: local file header out of bounds.",
    );
  }
  if (localOffsets.has(offset)) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: duplicate local file header offset.",
    );
  }
  localOffsets.add(offset);
  if (readUint32LE(buf, offset) !== LOCAL_FILE_SIGNATURE) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: corrupt local file header.",
    );
  }
  const nameLen = readUint16LE(buf, offset + 26);
  const extraLen = readUint16LE(buf, offset + 28);
  const dataStart = offset + LOCAL_HEADER_FIXED_SIZE + nameLen + extraLen;
  const dataEnd = dataStart + record.compressedSize;
  if (dataEnd > directory.start) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: compressed payload out of bounds.",
    );
  }
  if (ranges.some(([start, end]) => offset < end && dataEnd > start)) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Invalid artifact ZIP: overlapping entry payload ranges.",
    );
  }
  ranges.push([offset, dataEnd]);
  return buf.subarray(dataStart, dataEnd);
}

function inflateBounded(compressed: Uint8Array, maxBytes: number): Uint8Array {
  try {
    const out = inflateRawSync(compressed, { maxOutputLength: maxBytes });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Artifact ZIP entry exceeds maximum uncompressed limit (${maxBytes} bytes) or is corrupt.`,
    );
  }
}

function decodeEntryRecord(options: {
  readonly zipBytes: Uint8Array;
  readonly record: CentralDirectoryRecord;
  readonly directory: CentralDirectory;
  readonly localOffsets: Set<number>;
  readonly ranges: [number, number][];
  readonly maxEntryBytes: number;
}): ZipEntry | null {
  const { record, maxEntryBytes } = options;
  if (record.name === "" || record.name.endsWith("/")) return null;
  const safeName = normalizeSafeZipEntryPath(record.name);
  if (safeName === null) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Refusing artifact ZIP with unsafe or path-traversal entry path.",
    );
  }
  if (record.method !== METHOD_STORED && record.method !== METHOD_DEFLATED) return null;
  if (
    record.uncompressedSize > maxEntryBytes ||
    (record.method === METHOD_STORED && record.compressedSize > maxEntryBytes)
  ) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Artifact ZIP entry "${safeName}" exceeds max entry size (${maxEntryBytes} bytes).`,
    );
  }
  const payload = readCompressedPayload(
    options.zipBytes,
    record,
    options.directory,
    options.localOffsets,
    options.ranges,
  );
  if (record.method === METHOD_STORED && payload.byteLength !== record.uncompressedSize) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Invalid artifact ZIP: stored entry "${safeName}" size mismatch.`,
    );
  }
  const data =
    record.method === METHOD_STORED ? payload.slice() : inflateBounded(payload, maxEntryBytes);
  if (data.byteLength > maxEntryBytes) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Artifact ZIP entry "${safeName}" exceeds max entry size (${maxEntryBytes} bytes).`,
    );
  }
  return Object.freeze({ name: safeName, data });
}

export function extractSafeZipEntries(
  zipBytes: Uint8Array,
  limits: ExtractZipLimits = {},
): readonly ZipEntry[] {
  const maxArchiveBytes = Math.max(1, limits.maxArchiveBytes ?? MAX_ARTIFACT_ZIP_BYTES);
  const maxEntryBytes = Math.max(1, limits.maxEntryBytes ?? MAX_ARTIFACT_ENTRY_BYTES);
  const maxTotalBytes = Math.max(
    maxEntryBytes,
    limits.maxTotalBytes ?? MAX_ARTIFACT_TOTAL_UNCOMPRESSED_BYTES,
  );
  const maxEntries = Math.max(1, limits.maxEntries ?? MAX_ARTIFACT_ZIP_ENTRIES);

  if (zipBytes.byteLength > maxArchiveBytes) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Artifact ZIP size (${zipBytes.byteLength} bytes) exceeds limit (${maxArchiveBytes} bytes).`,
    );
  }

  const directory = readCentralDirectory(
    zipBytes,
    Math.max(maxEntries * 4, MAX_CENTRAL_DIR_RECORDS),
  );
  const localOffsets = new Set<number>();
  const ranges: [number, number][] = [];
  const entries: ZipEntry[] = [];
  let totalUncompressed = 0;

  for (const record of iterCentralDirectory(zipBytes, directory)) {
    const entry = decodeEntryRecord({
      zipBytes,
      record,
      directory,
      localOffsets,
      ranges,
      maxEntryBytes,
    });
    if (entry === null) continue;
    totalUncompressed += entry.data.byteLength;
    if (totalUncompressed > maxTotalBytes) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Artifact ZIP uncompressed size exceeds limit (${maxTotalBytes} bytes).`,
      );
    }
    entries.push(entry);
    if (entries.length >= maxEntries) break;
  }

  return Object.freeze(entries);
}

export function readRunArtifactPayloadText(options: {
  readonly bytes: Uint8Array;
  readonly artifactName: string;
  readonly requestedEntry?: string | undefined;
  readonly limits?: ExtractZipLimits | undefined;
}): string {
  if (hasZipSignature(options.bytes)) {
    const entries = extractSafeZipEntries(options.bytes, options.limits);
    return selectZipEntryText(entries, options.requestedEntry);
  }
  const maxEntryBytes = Math.max(1, options.limits?.maxEntryBytes ?? MAX_ARTIFACT_ENTRY_BYTES);
  return decodeRawSingleFileArtifact(
    options.bytes,
    options.artifactName,
    options.requestedEntry,
    maxEntryBytes,
  );
}

function selectZipEntryText(
  entries: readonly ZipEntry[],
  requestedEntry: string | undefined,
): string {
  if (entries.length === 0) {
    throw new CloudDelegateError("UPSTREAM_FAILED", "Artifact ZIP contains no readable files.");
  }
  if (requestedEntry !== undefined && requestedEntry.trim() !== "") {
    const safeReq = normalizeSafeZipEntryPath(requestedEntry.trim());
    if (safeReq === null) {
      throw new CloudDelegateError(
        "USAGE",
        `Invalid artifact entry path "${requestedEntry}".`,
        "Entry paths must be relative POSIX paths without '..' segments or drive prefixes.",
      );
    }
    const exact = entries.find((e) => e.name === safeReq);
    if (exact === undefined) {
      const names = entries
        .slice(0, 10)
        .map((e) => e.name)
        .join(", ");
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Artifact entry "${safeReq}" not found in archive.`,
        `Available entries: ${names}`,
      );
    }
    return UTF8_DECODER.decode(exact.data);
  }
  if (entries.length === 1) {
    return UTF8_DECODER.decode(entries[0]?.data ?? new Uint8Array());
  }
  const preferred = entries.find((e) => /\.(?:md|json|txt|jsonl|log)$/i.test(e.name)) ?? entries[0];
  return UTF8_DECODER.decode(preferred?.data ?? new Uint8Array());
}
