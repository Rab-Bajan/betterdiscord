/**
 * The shared-deck edit model. The uploaded .pptx never changes: the server keeps only a `DeckState`
 * (edits on top of it) and every client replays it on its own parse of the file.
 *
 * This file is identical in the backend (`src/modules/slides/ops.ts`) and the frontend
 * (`features/activities/slides/lib/ops.ts`). Change both together.
 */

/** Text formatting applied to a whole text box. */
export interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  /** Points. */
  size?: number;
  /** `#rrggbb` */
  color?: string;
  align?: 'left' | 'center' | 'right' | 'justify';
}

/** Overrides of one shape. Geometry is in EMU, as in the file. */
export interface ShapePatch {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** One entry per paragraph. */
  text?: string[];
  style?: TextStyle;
  deleted?: boolean;
}

/** A shape that is not in the file; its geometry and text live in `patches` like any other. */
export interface AddedShape {
  /** `a-…` */
  id: string;
  kind: 'text' | 'image';
  /** Images only: an `/uploads/…` path. */
  src?: string;
}

export interface SlideEntry {
  /** `s<sldId>` for a slide of the file, `n-…` for an added one. */
  id: string;
  /** The slide of the file it shows; null = blank. */
  source: string | null;
}

export interface DeckState {
  slides: SlideEntry[];
  /** slideId → shapeId → patch */
  patches: Record<string, Record<string, ShapePatch>>;
  /** slideId → shapes, in paint order */
  added: Record<string, AddedShape[]>;
}

export type Op =
  | { type: 'patch'; slideId: string; shapeId: string; patch: ShapePatch }
  | { type: 'addShape'; slideId: string; shape: AddedShape; patch: ShapePatch }
  /** `copyFrom` duplicates that slide with its edits; otherwise a blank slide. */
  | { type: 'addSlide'; id: string; index: number; copyFrom?: string }
  | { type: 'removeSlide'; slideId: string }
  | { type: 'moveSlide'; slideId: string; index: number };

export const SLIDE_ID = /^(s\d{1,10}|n-[0-9a-z]{4,32})$/;
/** `p<cNvPr id>` for shapes of the file, `a-…` for added ones. */
export const SHAPE_ID = /^(p\d{1,10}|a-[0-9a-z]{4,32})$/;
export const MAX_SLIDES = 300;
export const MAX_ADDED_PER_SLIDE = 100;

export function initialState(slideIds: readonly string[]): DeckState {
  return { slides: slideIds.map((id) => ({ id, source: id })), patches: {}, added: {} };
}

/** The new state, or null when the op does not fit (unknown slide, duplicate id, a limit). Pure. */
export function applyOp(state: DeckState, op: Op): DeckState | null {
  const at = (id: string): number => state.slides.findIndex((s) => s.id === id);
  const clamp = (index: number, max: number): number => Math.max(0, Math.min(max, Math.trunc(index)));

  switch (op.type) {
    case 'patch': {
      if (at(op.slideId) < 0) return null;
      const slide = state.patches[op.slideId] ?? {};
      return { ...state, patches: { ...state.patches, [op.slideId]: { ...slide, [op.shapeId]: merge(slide[op.shapeId], op.patch) } } };
    }
    case 'addShape': {
      const list = state.added[op.slideId] ?? [];
      if (at(op.slideId) < 0 || list.length >= MAX_ADDED_PER_SLIDE || list.some((s) => s.id === op.shape.id)) return null;
      return {
        ...state,
        added: { ...state.added, [op.slideId]: [...list, op.shape] },
        patches: { ...state.patches, [op.slideId]: { ...state.patches[op.slideId], [op.shape.id]: op.patch } }
      };
    }
    case 'addSlide': {
      if (state.slides.length >= MAX_SLIDES || at(op.id) >= 0) return null;
      const from = op.copyFrom === undefined ? undefined : state.slides[at(op.copyFrom)];
      if (op.copyFrom !== undefined && !from) return null;
      const slides = [...state.slides];
      slides.splice(clamp(op.index, slides.length), 0, { id: op.id, source: from?.source ?? null });
      if (!from) return { ...state, slides };
      const patches = state.patches[from.id];
      const added = state.added[from.id];
      return {
        slides,
        patches: patches ? { ...state.patches, [op.id]: patches } : state.patches,
        added: added ? { ...state.added, [op.id]: added } : state.added
      };
    }
    case 'removeSlide': {
      if (at(op.slideId) < 0 || state.slides.length <= 1) return null;
      const { [op.slideId]: _p, ...patches } = state.patches;
      const { [op.slideId]: _a, ...added } = state.added;
      return { slides: state.slides.filter((s) => s.id !== op.slideId), patches, added };
    }
    case 'moveSlide': {
      const from = at(op.slideId);
      if (from < 0) return null;
      const slides = [...state.slides];
      const [entry] = slides.splice(from, 1);
      slides.splice(clamp(op.index, slides.length), 0, entry!);
      return { ...state, slides };
    }
    default:
      return null;
  }
}

function merge(old: ShapePatch | undefined, next: ShapePatch): ShapePatch {
  const style = old?.style || next.style ? { style: { ...old?.style, ...next.style } } : {};
  return { ...old, ...next, ...style };
}
