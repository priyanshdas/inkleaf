// SPDX-License-Identifier: GPL-3.0-or-later
// The Shapes button in the tool rail. The ribbon has a button for each shape
// and every shape keeps its own letter, but the rail has room for one, so it
// carries the last shape you used and opens a small gallery with the rest
// (ellipse, line, arrow, cloud, polygon, callout). Foxit's shape tool works
// the same way: one button, a gallery behind it, and the gallery's last pick
// stays on the button.

import { msg, t } from '../shared/i18n';
import { icon } from './ui';
import { toolKey } from './shortcuts';
import type { Tool } from './types';

export interface Shape {
  tool: Tool;
  label: string;
  icon: string;
}

/** The shapes behind the rail's Shapes button, in the order the gallery shows them. */
export const SHAPES: Shape[] = [
  { tool: 'rect', label: msg('Rectangle'), icon: 'square' },
  { tool: 'ellipse', label: msg('Ellipse'), icon: 'circle' },
  { tool: 'line', label: msg('Line'), icon: 'minus' },
  { tool: 'arrow', label: msg('Arrow'), icon: 'move-up-right' },
  { tool: 'cloud', label: msg('Cloud'), icon: 'cloud' },
  { tool: 'polygon', label: msg('Polygon'), icon: 'pentagon' },
  { tool: 'callout', label: msg('Callout'), icon: 'message-square' },
];

export const SHAPE_TOOLS = new Set<Tool>(SHAPES.map((s) => s.tool));

const STORE = 'inkleaf.shape-tool.v1';

export function shapeFor(tool: Tool): Shape | null {
  return SHAPES.find((s) => s.tool === tool) ?? null;
}

/** The shape the Shapes button stands for right now: the last one you drew with. */
export function lastShape(): Shape {
  let saved: string | null = null;
  try { saved = localStorage.getItem(STORE); } catch { /* private mode */ }
  return SHAPES.find((s) => s.tool === saved) ?? SHAPES[0];
}

export function rememberShape(tool: Tool) {
  if (!shapeFor(tool)) return;
  try { localStorage.setItem(STORE, tool); } catch { /* private mode */ }
}

/**
 * Draws the last shape on the rail button: its icon, and its name in the
 * button's label so the card and a screen reader say which shape it will
 * draw. The visible name stays "Shapes", because the button is the way in to
 * all seven and a button called "Rectangle" hides the other six.
 */
export function paintShapeButton(button: HTMLElement, tool?: Tool) {
  const shape = (tool && shapeFor(tool)) || lastShape();
  button.dataset.tool = shape.tool;
  const text = document.createElement('span');
  text.textContent = t('Shapes');
  button.replaceChildren(icon(shape.icon), text);
  button.setAttribute('aria-label', t('Shapes: {shape}', { shape: t(shape.label) }));
  // the rail's own card shows the name and the letter, so no title attribute:
  // it would put the browser's tooltip on top of the card
  button.dataset.shapeKey = toolKey(shape.tool) ?? '';
}
