import { jsonResponse } from "@melodic-software/mcp-skills/sdk";
import type { MiroApi } from "@mirohq/miro-api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { collectUpTo, MAX_PAGE_SIZE, type PaginatedItems } from "./pagination.ts";

const DEFAULT_OVERLAP_THRESHOLD = 195;
const TRUNCATE_LENGTH = 60;
const ELLIPSIS = "...";
const CANVAS_SPACE = "canvas";

export interface FrameTransform {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RawOverlapItem {
  readonly id: string;
  readonly content: string;
  readonly x: number;
  readonly y: number;
  readonly parentId?: string | undefined;
  readonly relativeTo?: string | undefined;
}

export interface OverlapItem {
  id: string;
  content: string;
  x: number;
  y: number;
  coordinateSpace?: string | undefined;
}

export interface OverlapPair {
  a: OverlapItem;
  b: OverlapItem;
  dx: number;
  dy: number;
}

function relativeParentId(item: RawOverlapItem): string | undefined {
  return item.relativeTo === "canvas_center" ? undefined : item.parentId;
}

export function normalizeOverlapItems(
  rawItems: readonly RawOverlapItem[],
  frames: ReadonlyMap<string, FrameTransform>,
): OverlapItem[] {
  return rawItems.map((item) => {
    const parentId = relativeParentId(item);
    if (parentId === undefined) {
      return { id: item.id, content: item.content, x: item.x, y: item.y };
    }
    const frame = frames.get(parentId);
    if (frame === undefined) {
      return {
        id: item.id,
        content: item.content,
        x: item.x,
        y: item.y,
        coordinateSpace: parentId,
      };
    }
    return {
      id: item.id,
      content: item.content,
      x: frame.x - frame.width / 2 + item.x,
      y: frame.y - frame.height / 2 + item.y,
    };
  });
}

export function detectOverlaps(items: OverlapItem[], threshold: number): OverlapPair[] {
  const overlaps: OverlapPair[] = [];
  for (const [i, a] of items.entries()) {
    const spaceA = a.coordinateSpace ?? CANVAS_SPACE;
    for (const b of items.slice(i + 1)) {
      if (spaceA !== (b.coordinateSpace ?? CANVAS_SPACE)) continue;
      const dx = Math.abs(a.x - b.x);
      const dy = Math.abs(a.y - b.y);
      if (dx < threshold && dy < threshold) {
        overlaps.push({ a, b, dx, dy });
      }
    }
  }
  return overlaps;
}

function truncate(s: string): string {
  if (s.length <= TRUNCATE_LENGTH) return s;
  return s.slice(0, TRUNCATE_LENGTH - ELLIPSIS.length) + ELLIPSIS;
}

function formatItem(item: OverlapItem) {
  return {
    id: item.id,
    content: truncate(item.content),
    x: item.x,
    y: item.y,
  };
}

type MiroBoard = Awaited<ReturnType<MiroApi["getBoard"]>>;

function toRawOverlapItem(item: {
  id?: string | undefined;
  position?: unknown;
  data?: unknown;
  parent?: unknown;
}): RawOverlapItem | undefined {
  const pos = item.position as { x?: number; y?: number; relativeTo?: string } | undefined;
  if (pos?.x == null || pos.y == null) return undefined;
  const data = item.data as { content?: string } | undefined;
  const parent = item.parent as { id?: string } | undefined;
  return {
    id: item.id ?? "",
    content: data?.content ?? "",
    x: pos.x,
    y: pos.y,
    ...(parent?.id === undefined ? {} : { parentId: parent.id }),
    ...(pos.relativeTo === undefined ? {} : { relativeTo: pos.relativeTo }),
  };
}

async function* rawStickyItems(board: MiroBoard): AsyncGenerator<RawOverlapItem> {
  for await (const item of board.getAllItems({ type: "sticky_note", limit: MAX_PAGE_SIZE })) {
    const raw = toRawOverlapItem(item);
    if (raw !== undefined) {
      yield raw;
    }
  }
}

async function collectRawStickyItems(
  board: MiroBoard,
  maxItems: number,
): Promise<PaginatedItems<RawOverlapItem>> {
  return await collectUpTo(rawStickyItems(board), maxItems, (item) => item);
}

async function collectFrameTransforms(
  board: MiroBoard,
  neededParentIds: ReadonlySet<string>,
): Promise<Map<string, FrameTransform>> {
  const transforms = new Map<string, FrameTransform>();
  if (neededParentIds.size === 0) return transforms;

  for await (const frame of board.getAllItems({ type: "frame", limit: MAX_PAGE_SIZE })) {
    const id = frame.id;
    if (id === undefined || !neededParentIds.has(id)) continue;
    const pos = frame.position as { x?: number; y?: number } | undefined;
    const geo = frame.geometry as { width?: number; height?: number } | undefined;
    if (pos?.x != null && pos.y != null && geo?.width != null && geo.height != null) {
      transforms.set(id, {
        x: pos.x,
        y: pos.y,
        width: geo.width,
        height: geo.height,
      });
    }
    if (transforms.size >= neededParentIds.size) break;
  }
  return transforms;
}

export function registerOverlapTools(server: McpServer, api: MiroApi): void {
  server.registerTool(
    "miro_detect_overlaps",
    {
      description:
        "Find sticky notes that cover each other on a Miro board. Use this after placing multiple notes with miro_create_sticky_notes, then move the overlapping ones with miro_update_sticky_note. Parent-relative coordinates inside frames are normalized to board coordinates before comparing. Returns { total_items, hasMore, overlap_count, overlaps }, where hasMore is true when additional sticky notes exist past max_items (default 500, max 2000) and each overlap is a pair a/b of { id, content, x, y } (content cut to 60 characters) with center distances dx and dy. A pair overlaps when its centers are closer than threshold on both axes. The default threshold of 195px fits square notes (~199px wide); raise it on boards with many rectangle notes (~350px wide).",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        threshold: z
          .number()
          .min(1)
          .max(500)
          .default(DEFAULT_OVERLAP_THRESHOLD)
          .describe("Overlap distance threshold in pixels (default 195 = sticky note width)"),
        max_items: z
          .number()
          .min(1)
          .max(2000)
          .default(500)
          .describe("Maximum sticky notes to scan (default 500, max 2000)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ board_id, threshold, max_items }) => {
      const board = await api.getBoard(board_id);
      const { items: rawItems, hasMore } = await collectRawStickyItems(board, max_items);
      const neededParentIds = new Set<string>();
      for (const item of rawItems) {
        const parentId = relativeParentId(item);
        if (parentId !== undefined) {
          neededParentIds.add(parentId);
        }
      }
      const frameTransforms = await collectFrameTransforms(board, neededParentIds);
      const items = normalizeOverlapItems(rawItems, frameTransforms);
      const overlaps = detectOverlaps(items, threshold);

      return jsonResponse({
        total_items: items.length,
        hasMore,
        overlap_count: overlaps.length,
        overlaps: overlaps.map((o) => ({
          a: formatItem(o.a),
          b: formatItem(o.b),
          dx: Math.round(o.dx),
          dy: Math.round(o.dy),
        })),
      });
    },
  );
}
