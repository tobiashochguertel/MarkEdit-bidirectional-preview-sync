import type { EditorView } from '@codemirror/view';
import type { BlockEntry } from './previewBlocks';

/**
 * Piecewise-linear mapping between source lines and pixels in both panes.
 *
 * A source line is a float: the integer part is the 0-based line index and the
 * fraction is the position inside that line. A rendered block that covers
 * several source lines (for example a table rendered by interactive-tables, or
 * a fenced code block) is interpolated across its full height, so a line in the
 * middle of the block maps to the middle of the rendered block in both
 * directions.
 *
 * Preview coordinates are relative to the content box: `paddingTop` (the
 * preview pane's padding) is subtracted from the block tops measured from the
 * pane's border box, so line 0 sits at y = 0.
 */

/**
 * Scroll-mapping blocks only: nested rendered elements (for example an `<li>`
 * inside a `<ul>`) repeat a subset of their parent block's source lines. Keep
 * only the outermost block per line range so the mapping stays monotonic.
 * Selection mapping keeps using the full, nested list.
 */
export function normalizeScrollBlocks(entries: BlockEntry[]): BlockEntry[] {
  const sorted = entries
    // Collapsed/folded preview sections keep their blocks in the DOM with no
    // layout box; they do not occupy scroll space and must not split the map.
    .filter(entry => entry.element.offsetHeight > 0)
    .sort(
      (a, b) => a.from - b.from || (b.to - b.from) - (a.to - a.from) || b.height - a.height || a.top - b.top,
    );
  const result: BlockEntry[] = [];
  for (const entry of sorted) {
    const previous = result[result.length - 1];
    if (previous !== undefined && entry.from <= previous.to) {
      continue;
    }
    result.push(entry);
  }
  return result;
}

/**
 * Preview content-box y for a source line. Returns undefined when the preview
 * has no rendered blocks yet.
 */
export function previewContentYForLine(s: number, blocks: BlockEntry[], paddingTop: number): number | undefined {
  if (blocks.length === 0) {
    return undefined;
  }

  const first = blocks[0];
  const firstTop = first.top - paddingTop;
  if (s <= first.from) {
    return first.from > 0 ? Math.max(0, firstTop) * clamp01(s / first.from) : 0;
  }

  const index = lastBlockStartingAtOrBefore(blocks, s);
  const block = blocks[index];
  const next = blocks[index + 1];
  const blockTop = block.top - paddingTop;
  const end = block.to + 1;
  const count = Math.max(1, end - block.from);

  if (s <= end || next === undefined) {
    const clamped = Math.min(s, end);
    return blockTop + (block.height * (clamped - block.from)) / count;
  }

  // Between two blocks: spread the source lines across the visual gap.
  const nextTop = next.top - paddingTop;
  const blockBottom = blockTop + block.height;
  const gap = Math.max(1, next.from - end);
  return blockBottom + (nextTop - blockBottom) * clamp01((s - end) / gap);
}

/**
 * Inverse of previewContentYForLine: the source line at a preview content-box y.
 */
export function previewLineForContentY(y: number, blocks: BlockEntry[], paddingTop: number): number | undefined {
  if (blocks.length === 0) {
    return undefined;
  }

  const first = blocks[0];
  const firstTop = first.top - paddingTop;
  if (y <= firstTop) {
    return first.from > 0 ? first.from * clamp01(y / Math.max(1, firstTop)) : first.from;
  }

  const index = lastBlockStartingAtOrBeforeY(blocks, y, paddingTop);
  if (index < 0) {
    return first.from;
  }

  const block = blocks[index];
  const blockTop = block.top - paddingTop;
  const blockBottom = blockTop + block.height;
  const count = Math.max(1, block.to - block.from + 1);
  if (y <= blockBottom) {
    return block.from + ((y - blockTop) / Math.max(1, block.height)) * count;
  }

  const next = blocks[index + 1];
  const end = block.to + 1;
  if (next === undefined || next.from <= end) {
    return end;
  }

  const nextTop = next.top - paddingTop;
  const gapHeight = nextTop - blockBottom;
  if (gapHeight <= 0) {
    return end;
  }
  return end + (next.from - end) * clamp01((y - blockBottom) / gapHeight);
}

/**
 * Source line at a CodeMirror content y. A multi-line block (one rendered block
 * widget covering several source lines) is interpolated across its full height
 * and source-line range, instead of collapsing the whole block onto its first
 * line.
 */
export function editorLineAtContentY(view: EditorView, contentY: number): number {
  const doc = view.state.doc;
  const y = Math.max(0, contentY);
  const block = view.lineBlockAtHeight(y);
  const startLine = doc.lineAt(block.from).number - 1;
  const endLine = doc.lineAt(Math.max(block.from, block.to - 1)).number - 1;
  const count = Math.max(1, endLine - startLine + 1);
  const progress = block.height > 0 ? clamp01((y - block.top) / block.height) : 0;
  return startLine + progress * count;
}

/**
 * Inverse of editorLineAtContentY: CodeMirror content y for a source line.
 */
export function editorContentYForLine(view: EditorView, sourceLine: number): number {
  const doc = view.state.doc;
  const lastLine = doc.lines - 1;
  const lineIndex = Math.max(0, Math.min(lastLine, Math.floor(sourceLine)));
  const pos = doc.line(lineIndex + 1).from;
  const block = view.lineBlockAt(pos);
  const startLine = doc.lineAt(block.from).number - 1;
  const endLine = doc.lineAt(Math.max(block.from, block.to - 1)).number - 1;
  const count = Math.max(1, endLine - startLine + 1);
  const within = Math.max(0, Math.min(count, sourceLine - startLine));
  return block.top + (block.height * within) / count;
}

function lastBlockStartingAtOrBefore(blocks: BlockEntry[], s: number): number {
  let low = 0;
  let high = blocks.length - 1;
  let index = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (blocks[mid].from <= s) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return index;
}

function lastBlockStartingAtOrBeforeY(blocks: BlockEntry[], y: number, paddingTop: number): number {
  let low = 0;
  let high = blocks.length - 1;
  let index = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (blocks[mid].top - paddingTop <= y) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return index;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
