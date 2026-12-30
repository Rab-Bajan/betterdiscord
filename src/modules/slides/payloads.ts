import { ValidationError } from '../../core/errors/ValidationError.ts';
import { INVALID_PAYLOAD_MESSAGE, PayloadReader } from '../../core/validation/PayloadReader.ts';
import { MAX_SLIDES, SHAPE_ID, SLIDE_ID } from './ops.ts';
import type { AddedShape, Op, ShapePatch, TextStyle } from './ops.ts';

/** Only files uploaded to this server: a member must not make the others load an address of their choice. */
const DECK_URL = /^\/uploads\/[^/\\?#]+\.pptx$/i;
const IMAGE_URL = /^\/uploads\/[^/\\?#]+\.(png|jpe?g|gif|webp)$/i;
const FILE_SLIDE_ID = /^s\d{1,10}$/;
/** New slides and shapes may not take an id that belongs to the file. */
const NEW_SLIDE_ID = /^n-[0-9a-z]{4,32}$/;
const NEW_SHAPE_ID = /^a-[0-9a-z]{4,32}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const MAX_NAME = 200;
const MAX_URL = 1000;
const MAX_NUMBER = 1e9;
const MAX_LINES = 500;
const MAX_CHARS = 20_000;

export interface LockTarget {
  slideId: string;
  shapeId: string;
}

const invalid = (field: string): ValidationError => new ValidationError(INVALID_PAYLOAD_MESSAGE, { field });

function matching(reader: PayloadReader, key: string, pattern: RegExp): string {
  const value = reader.requireString(key, { maxLength: MAX_URL });
  if (!pattern.test(value)) throw invalid(key);
  return value;
}

function object(reader: PayloadReader, key: string): PayloadReader {
  const value = reader.optionalObject(key);
  if (!value) throw invalid(key);
  return value;
}

export function parseCreate(payload: unknown): { name: string; fileUrl: string; slideIds: string[] } {
  const reader = new PayloadReader(payload);
  const name = reader.requireString('name', { trim: true, maxLength: MAX_NAME });
  const fileUrl = matching(reader, 'fileUrl', DECK_URL);
  const slideIds = reader.optionalArray('slideIds', {
    maxLength: MAX_SLIDES,
    item: (id: unknown) => {
      if (typeof id !== 'string' || !FILE_SLIDE_ID.test(id)) throw invalid('slideIds');
      return id;
    }
  });
  if (!slideIds?.length || new Set(slideIds).size !== slideIds.length) throw invalid('slideIds');
  return { name, fileUrl, slideIds };
}

/** null releases the lock. */
export function parseLockTarget(payload: unknown): LockTarget | null {
  const target = new PayloadReader(payload).optionalObject('target');
  return target ? { slideId: matching(target, 'slideId', SLIDE_ID), shapeId: matching(target, 'shapeId', SHAPE_ID) } : null;
}

export function parseSlideId(payload: unknown): string | null {
  const reader = new PayloadReader(payload);
  return reader.has('slideId') ? matching(reader, 'slideId', SLIDE_ID) : null;
}

/** Rebuilds the op from its known fields only, so nothing unchecked is stored or relayed. */
export function parseOp(payload: unknown): Op {
  const op = object(new PayloadReader(payload), 'op');
  const type = op.requireEnum('type', ['patch', 'addShape', 'addSlide', 'removeSlide', 'moveSlide']);
  switch (type) {
    case 'patch':
      return { type, slideId: matching(op, 'slideId', SLIDE_ID), shapeId: matching(op, 'shapeId', SHAPE_ID), patch: parsePatch(op) };
    case 'addShape':
      return { type, slideId: matching(op, 'slideId', SLIDE_ID), shape: parseShape(object(op, 'shape')), patch: parsePatch(op) };
    case 'addSlide':
      return {
        type, id: matching(op, 'id', NEW_SLIDE_ID), index: parseIndex(op),
        ...(op.has('copyFrom') ? { copyFrom: matching(op, 'copyFrom', SLIDE_ID) } : {})
      };
    case 'removeSlide':
      return { type, slideId: matching(op, 'slideId', SLIDE_ID) };
    case 'moveSlide':
      return { type, slideId: matching(op, 'slideId', SLIDE_ID), index: parseIndex(op) };
  }
}

const parseIndex = (op: PayloadReader): number => op.requireInt('index', { min: -MAX_NUMBER, max: MAX_NUMBER });

function parseShape(shape: PayloadReader): AddedShape {
  const id = matching(shape, 'id', NEW_SHAPE_ID);
  const kind = shape.requireEnum('kind', ['text', 'image']);
  return kind === 'image' ? { id, kind, src: matching(shape, 'src', IMAGE_URL) } : { id, kind };
}

function parsePatch(op: PayloadReader): ShapePatch {
  const reader = object(op, 'patch');
  const patch: ShapePatch = {};
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    const value = reader.optionalNumber(key, { min: -MAX_NUMBER, max: MAX_NUMBER });
    if (value !== undefined) patch[key] = value;
  }
  const text = reader.optionalArray('text', {
    maxLength: MAX_LINES,
    item: (line: unknown) => {
      if (typeof line !== 'string') throw invalid('text');
      return line;
    }
  });
  if (text) {
    if (text.reduce((sum, line) => sum + line.length, 0) > MAX_CHARS) throw invalid('text');
    patch.text = text;
  }
  const style = reader.optionalObject('style');
  if (style) patch.style = parseStyle(style);
  const deleted = reader.optionalBoolean('deleted');
  if (deleted !== undefined) patch.deleted = deleted;
  return patch;
}

function parseStyle(reader: PayloadReader): TextStyle {
  const style: TextStyle = {};
  const bold = reader.optionalBoolean('bold');
  const italic = reader.optionalBoolean('italic');
  const size = reader.optionalNumber('size', { min: 1, max: 400 });
  if (bold !== undefined) style.bold = bold;
  if (italic !== undefined) style.italic = italic;
  if (size !== undefined) style.size = size;
  if (reader.has('color')) style.color = matching(reader, 'color', COLOR);
  if (reader.has('align')) style.align = reader.requireEnum('align', ['left', 'center', 'right', 'justify']);
  return style;
}
