// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { MonitorTopology, TopologyPanel } from '@graphloom/sdk';
import { Canvas, clipText, widthOf } from './cells.js';
import type { TopologyDrawing } from './topology.js';

type Node = MonitorTopology['nodes'][number];
type Edge = MonitorTopology['edges'][number];
type Point = { x: number; y: number };
type Route = { id: string; points: Point[]; dashed?: boolean; live?: boolean };
interface Box { node: Node; label: string; marker: string; info: string; tags: string[]; onPath: boolean; side: boolean; w: number; x: number; y: number }

/** At most this many back/skip edges are routed individually; more are folded into a labelled summary. */
const MAX_ROUTED = 3;
const MAX_HEIGHT = 72;
const GAP = 3;

const light = { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│', up: '┴' };
const heavy = { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '━', v: '┃', up: '┻' };
const dashed = { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '┄', v: '┆', up: '┴' };
const dashedHeavy = { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '╍', v: '╏', up: '┻' };

const legendText: Record<string, string> = { '✓': '✓ accepted', '✗': '✗ failed', '◆': '◆ visited, not accepted', '○': '○ not on live path', '?': '? traversal unknown' };

/** Expand orthogonal corner points into cells; null when a segment is diagonal. */
function trace(points: Point[]): Point[] | null {
  const route: Point[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!; const b = points[i]!;
    if (a.x !== b.x && a.y !== b.y) return null;
    const dx = Math.sign(b.x - a.x); const dy = Math.sign(b.y - a.y);
    const distance = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    for (let step = i === 1 ? 0 : 1; step <= distance; step++) route.push({ x: a.x + step * dx, y: a.y + step * dy });
  }
  return route.length >= 2 ? route : null;
}

/** Every routed cell belongs to exactly one edge; a touch or crossing rejects the whole set. */
function qualify(routes: Route[], canvas: Canvas, blocked: (p: Point) => boolean): Map<Route, Point[]> | null {
  const occupied = new Set<string>();
  const traced = new Map<Route, Point[]>();
  for (const route of routes) {
    const cells = trace(route.points);
    if (!cells) return null;
    for (const p of cells) {
      const key = `${p.x},${p.y}`;
      if (p.x < 0 || p.y < 0 || p.x >= canvas.width || p.y >= canvas.height || occupied.has(key) || blocked(p)) return null;
      occupied.add(key);
    }
    traced.set(route, cells);
  }
  return traced;
}

function paint(canvas: Canvas, route: Route, cells: Point[]): void {
  for (let i = 0; i < cells.length; i++) {
    const point = cells[i]!;
    const before = cells[Math.max(0, i - 1)]!; const after = cells[Math.min(cells.length - 1, i + 1)]!;
    const north = before.y < point.y || after.y < point.y;
    const south = before.y > point.y || after.y > point.y;
    const west = before.x < point.x || after.x < point.x;
    const east = before.x > point.x || after.x > point.x;
    const g = route.live ? heavy : route.dashed ? dashed : light;
    let glyph = north && east ? g.bl : north && west ? g.br : south && east ? g.tl : south && west ? g.tr : west || east ? g.h : g.v;
    if (i === cells.length - 1) glyph = point.x > before.x ? '►' : point.x < before.x ? '◄' : point.y > before.y ? '▼' : '▲';
    canvas.put(point.x, point.y, glyph);
  }
}

function drawBox(canvas: Canvas, box: Box, height: number, style: typeof light): void {
  const { x, y, w } = box;
  canvas.put(x, y, `${style.tl}${style.h.repeat(w - 2)}${style.tr}`);
  canvas.put(x, y + height - 1, `${style.bl}${style.h.repeat(w - 2)}${style.br}`);
  for (let row = y + 1; row < y + height - 1; row++) { canvas.put(x, row, style.v); canvas.put(x + w - 1, row, style.v); }
  canvas.put(x + 2, y + 1, `${box.marker} ${box.label}`);
  if (box.info && height > 3) canvas.put(x + 2, y + 2, box.info);
}

function names(ids: string[], label: (id: string) => string): string { return ids.map(label).join(', '); }

/**
 * A graph whose graph-entered nodes form a forward chain in declaration order is drawn as that
 * chain with its live path, start/terminal and supervisor-only nodes; back and skip edges are routed
 * only when few and unambiguous, otherwise folded into a directed summary. Undefined: not a chain.
 */
export function drawChain(panel: TopologyPanel, width: number): TopologyDrawing | undefined {
  const { topology, stages } = panel.content;
  const chain = topology.nodes.filter(node => node.entry !== 'supervisor');
  const supervisors = topology.nodes.filter(node => node.entry === 'supervisor');
  if (!chain.length || (topology.start != null && chain[0]!.id !== topology.start)) return undefined;
  const index = new Map(chain.map((node, i) => [node.id, i]));
  const supervisorIds = new Set(supervisors.map(node => node.id));
  const forwardPairs = new Set<number>();
  const others: Edge[] = []; const leaving = new Map<string, Edge[]>();
  for (const edge of topology.edges) {
    if (supervisorIds.has(edge.to)) return undefined;
    if (supervisorIds.has(edge.from)) {
      if (!index.has(edge.to)) return undefined;
      leaving.set(edge.from, [...(leaving.get(edge.from) ?? []), edge]);
      continue;
    }
    const a = index.get(edge.from); const b = index.get(edge.to);
    if (a === undefined || b === undefined) return undefined;
    if (b === a + 1 && !forwardPairs.has(a)) forwardPairs.add(a); else others.push(edge);
  }
  if (forwardPairs.size !== chain.length - 1) return undefined;

  const labelOf = (id: string): string => clipText(topology.nodes.find(node => node.id === id)?.label ?? id, 24);
  const path = topology.path;
  const pathIndex = new Map((path ?? []).map((visit, i) => [visit.stageId, i]));
  const side = topology.sideVisit ?? null;
  const boxFor = (node: Node): Box => {
    const stage = stages.find(value => value.id === node.id);
    const visit = path?.find(value => value.stageId === node.id);
    const isSide = side?.stageId === node.id;
    const onPath = visit !== undefined;
    const failed = stage !== undefined && /^(failed|error|invalid)$/.test(stage.status);
    const marker = stage?.accepted === true ? '✓' : failed ? '✗' : onPath || isSide ? '◆' : path === undefined && node.entry !== 'supervisor' ? '?' : '○';
    const info = isSide ? `side${side.visit === undefined ? '' : ` v${side.visit}`}` : visit ? [visit.visit === undefined ? '' : `v${visit.visit}`, visit.attempt === undefined ? '' : `a${visit.attempt}`].filter(Boolean).join(' ') : '';
    const tags = [...(topology.start === node.id ? ['start'] : []), ...(topology.terminal?.includes(node.id) ? ['end'] : []), ...(topology.current === node.id ? ['current'] : [])];
    const label = labelOf(node.id);
    return { node, label, marker, info, tags, onPath, side: isSide, w: Math.max(widthOf(`${marker} ${label}`), widthOf(info)) + 4, x: 0, y: 0 };
  };
  const boxes = chain.map(boxFor);
  const sideBoxes = supervisors.map(boxFor);
  const height = [...boxes, ...sideBoxes].some(box => box.info) ? 4 : 3;
  const styleOf = (box: Box): typeof light => box.node.entry === 'supervisor' ? (box.side ? dashedHeavy : dashed) : box.onPath ? heavy : light;
  /** An edge is traversed when the live path steps directly from its source to its target. */
  const traversed = (from: string, to: string): boolean => { const a = pathIndex.get(from); return a !== undefined && pathIndex.get(to) === a + 1; };
  const linked = (i: number): boolean => traversed(chain[i]!.id, chain[i + 1]!.id);

  // Fold back/skip edges by default when they follow the implicit chain's every-earlier-stage pattern or are many.
  const backs = others.filter(edge => index.get(edge.to)! < index.get(edge.from)!);
  const complete = chain.length >= 2 && backs.length === chain.length * (chain.length - 1) / 2 && new Set(backs.map(edge => `${edge.from}\u0000${edge.to}`)).size === backs.length;
  const selfLoops = others.some(edge => edge.from === edge.to);
  const routable = others.length > 0 && others.length <= MAX_ROUTED && !selfLoops && !(complete && chain.length >= 3);

  const foldNotes = (): string[] => {
    const lines: string[] = [];
    if (!others.length) return lines;
    if (complete && others.length === backs.length) {
      lines.push(`↺ ${backs.length} back edge${backs.length === 1 ? '' : 's'}: every stage after ${labelOf(chain[0]!.id)} can return to any earlier stage${topology.source === 'implicit' ? ' (implicit chain)' : ''}.`);
    } else {
      for (const node of chain) {
        const from = others.filter(edge => edge.from === node.id);
        const back = from.filter(edge => index.get(edge.to)! <= index.get(edge.from)!).map(edge => edge.to);
        const skip = from.filter(edge => index.get(edge.to)! > index.get(edge.from)!).map(edge => edge.to);
        const earlier = chain.slice(0, index.get(node.id)!).map(value => value.id);
        if (back.length) lines.push(back.length === earlier.length && back.every(id => earlier.includes(id)) && earlier.length > 1
          ? `↶ ${labelOf(node.id)} can return to any earlier stage (${names(back, labelOf)}).`
          : `↶ ${labelOf(node.id)} returns to: ${names(back, labelOf)}.`);
        if (skip.length) lines.push(`↷ ${labelOf(node.id)} skips ahead to: ${skip.map(id => `${labelOf(id)}${traversed(node.id, id) ? ' (live path)' : ''}`).join(', ')}.`);
      }
    }
    lines.push('Folded edges keep their direction; each is listed in the inventory below.');
    return lines;
  };
  const supervisorNotes = (): string[] => supervisors.map(node => {
    const targets = (leaving.get(node.id) ?? []).map(edge => edge.to);
    const allowance = node.maxVisits == null ? '' : `, max ${node.maxVisits} visit${node.maxVisits === 1 ? '' : 's'}`;
    const visit = topology.sideVisit === undefined ? 'side visit unknown' : side?.stageId === node.id ? `side visit${side.visit === undefined ? '' : ` v${side.visit}`} open${side.reason ? ` (${side.reason})` : ''}` : 'no side visit open';
    return `┄ ${labelOf(node.id)}: supervisor-only${allowance}; only the supervisor enters it and leaves it${targets.length ? ` (to ${names(targets, labelOf)})` : ''}; ${visit}.`;
  });
  const legend = (vertical = false): string => {
    const used = [...new Set([...boxes, ...sideBoxes].map(box => box.marker))];
    const parts = Object.keys(legendText).filter(marker => used.includes(marker)).map(marker => legendText[marker]!);
    return `Key: ${parts.join(' · ')}; ${vertical ? 'heavy box, ▼ = live path; ▽ = declared edge' : 'heavy box/arrow = live path'}${supervisors.length ? '; dashed = supervisor-only' : ''}${height > 3 ? '; vN aN = visit, attempt' : ''}.`;
  };

  const horizontal = (route: boolean): TopologyDrawing | undefined => {
    let x = 0;
    for (const box of boxes) { box.x = x; x += box.w + GAP; }
    const chainWidth = x - GAP;
    // Ports on box tops: arcs leaving leftwards first (short to long), then rightwards (long to short), so nested arcs never cross.
    const arcs = route ? others.map(edge => ({ edge, a: index.get(edge.from)!, b: index.get(edge.to)!, span: Math.abs(index.get(edge.to)! - index.get(edge.from)!) })) : [];
    const ports = new Map<string, { from: number; to: number }>();
    for (let k = 0; k < boxes.length; k++) {
      const ends = arcs.flatMap(arc => [
        ...(arc.a === k ? [{ arc, end: 'from' as const, other: arc.b }] : []),
        ...(arc.b === k ? [{ arc, end: 'to' as const, other: arc.a }] : []),
      ]);
      if (!ends.length) continue;
      const left = ends.filter(end => end.other < k).sort((p, q) => p.arc.span - q.arc.span || others.indexOf(p.arc.edge) - others.indexOf(q.arc.edge));
      const right = ends.filter(end => end.other > k).sort((p, q) => q.arc.span - p.arc.span || others.indexOf(p.arc.edge) - others.indexOf(q.arc.edge));
      const ordered = [...left, ...right];
      const box = boxes[k]!;
      const available = box.w - 4;
      if (ordered.length > available) return undefined;
      const step = ordered.length * 2 - 1 <= available ? 2 : 1;
      ordered.forEach((end, i) => {
        const column = box.x + 2 + i * step;
        const value = ports.get(end.arc.edge.id) ?? { from: -1, to: -1 };
        value[end.end] = column;
        ports.set(end.arc.edge.id, value);
      });
    }
    const lanes = new Map<string, number>();
    for (const arc of [...arcs].sort((p, q) => p.span - q.span || others.indexOf(p.edge) - others.indexOf(q.edge))) {
      const port = ports.get(arc.edge.id)!;
      const lo = Math.min(port.from, port.to) - 1; const hi = Math.max(port.from, port.to) + 1;
      let lane = 1;
      for (const other of arcs) {
        const placed = lanes.get(other.edge.id); if (placed === undefined) continue;
        const otherPort = ports.get(other.edge.id)!;
        if (Math.min(otherPort.from, otherPort.to) <= hi && Math.max(otherPort.from, otherPort.to) >= lo) lane = Math.max(lane, placed + 1);
      }
      lanes.set(arc.edge.id, lane);
    }
    const laneCount = Math.max(0, ...lanes.values());
    // A box's tags share one row when they fit above it, else stack one per row.
    const tagLines = boxes.map((box, i) => {
      const room = box.w + (i < boxes.length - 1 ? GAP - 1 : Math.max(0, width - box.x - box.w));
      const joined = box.tags.join(' · ');
      return widthOf(joined) <= room ? (joined ? [joined] : []) : box.tags.map(tag => clipText(tag, room));
    });
    const tagRow = Math.max(0, ...tagLines.map(lines => lines.length));
    const top = tagRow + (laneCount ? laneCount + 1 : 0);
    const bottom = top + height - 1;

    // One supervisor-only node is drawn under the chain with dashed fan-out to its targets; several are stacked.
    const sideRows: Array<{ box: Box; y: number; text: string }> = [];
    let connector: { box: Box; targets: number[]; join: number } | undefined;
    let y = bottom + 1;
    if (sideBoxes.length === 1 && (leaving.get(sideBoxes[0]!.node.id) ?? []).length) {
      const box = sideBoxes[0]!;
      const targets = [...new Set((leaving.get(box.node.id) ?? []).map(edge => { const target = boxes[index.get(edge.to)!]!; return target.x + Math.floor(target.w / 2); }))].sort((p, q) => p - q);
      const centre = Math.round(targets.reduce((sum, value) => sum + value, 0) / targets.length);
      box.x = Math.max(0, Math.min(Math.max(chainWidth, box.w) - box.w, centre - Math.floor(box.w / 2)));
      box.y = y + 2;
      connector = { box, targets, join: Math.max(box.x + 1, Math.min(box.x + box.w - 2, centre)) };
      sideRows.push({ box, y: box.y, text: [...box.tags, 'supervisor-only'].join(' · ') });
      y = box.y + height;
    } else {
      for (const box of sideBoxes) {
        box.x = 0; box.y = y + 1;
        const targets = (leaving.get(box.node.id) ?? []).map(edge => labelOf(edge.to));
        sideRows.push({ box, y: box.y, text: [...(targets.length ? [`┄► ${targets.join(', ')}`] : []), ...box.tags, 'supervisor-only'].join(' · ') });
        y = box.y + height;
      }
    }
    const canvasWidth = Math.max(chainWidth, ...sideBoxes.map(box => box.x + box.w));
    if (canvasWidth > width || y > MAX_HEIGHT) return undefined;
    const canvas = new Canvas(Math.max(1, width), Math.max(1, y));

    boxes.forEach((box, i) => {
      box.y = top;
      tagLines[i]!.forEach((text, row) => canvas.put(box.x, row, text));
      drawBox(canvas, box, height, styleOf(box));
      if (i < boxes.length - 1) canvas.put(box.x + box.w, top + 1, `${(linked(i) ? '━' : '─').repeat(GAP - 1)}►`);
    });
    if (route) {
      const routes: Route[] = arcs.map(arc => {
        const port = ports.get(arc.edge.id)!; const laneY = top - 1 - lanes.get(arc.edge.id)!;
        return { id: arc.edge.id, live: traversed(arc.edge.from, arc.edge.to), points: [{ x: port.from, y: top - 1 }, { x: port.from, y: laneY }, { x: port.to, y: laneY }, { x: port.to, y: top - 1 }] };
      });
      const qualified = qualify(routes, canvas, p => p.y < tagRow || p.y >= top);
      if (!qualified) return undefined;
      for (const [value, cells] of qualified) {
        paint(canvas, value, cells);
        const from = boxes[index.get(others.find(edge => edge.id === value.id)!.from)!]!;
        canvas.put(cells[0]!.x, top, styleOf(from) === heavy ? (value.live ? '┻' : '┸') : '┴');
      }
    }
    for (const row of sideRows) {
      drawBox(canvas, row.box, height, styleOf(row.box));
      const textX = row.box.x + row.box.w + 1;
      if (textX < width) canvas.put(textX, row.y + 1, clipText(row.text, width - textX));
    }
    if (connector) {
      const { box, targets, join } = connector;
      const arrowY = bottom + 1; const busY = bottom + 2;
      const lo = Math.min(join, ...targets); const hi = Math.max(join, ...targets);
      for (const column of targets) canvas.put(column, arrowY, '▲');
      for (let column = lo; column <= hi; column++) {
        const up = targets.includes(column); const down = column === join; const west = column > lo; const east = column < hi;
        const glyph = up && down ? (west && east ? '┼' : west ? '┤' : east ? '├' : '┆')
          : up ? (west && east ? '┴' : west ? '┘' : east ? '└' : '┆')
          : down ? (west && east ? '┬' : west ? '┐' : east ? '┌' : '┆') : '┄';
        canvas.put(column, busY, glyph);
      }
      canvas.put(join, box.y, box.side ? '┻' : '┴');
    }
    return { lines: canvas.lines().map(line => line.trimEnd()), notes: [...(route ? [] : foldNotes()), ...supervisorNotes(), legend()] };
  };

  const vertical = (): TopologyDrawing | undefined => {
    const boxWidth = Math.max(...boxes.map(box => box.w), ...sideBoxes.map(box => box.w));
    if (boxWidth > width) return undefined;
    const rows = boxes.length * (height + 1) - 1 + sideBoxes.length * (height + 1);
    if (rows > MAX_HEIGHT) return undefined;
    const canvas = new Canvas(Math.max(1, width), Math.max(1, rows));
    let y = 0;
    boxes.forEach((box, i) => {
      box.x = 0; box.y = y; box.w = boxWidth;
      drawBox(canvas, box, height, styleOf(box));
      if (box.tags.length && boxWidth + 1 < width) canvas.put(boxWidth + 1, y + 1, clipText(`◄ ${box.tags.join(' · ')}`, width - boxWidth - 1));
      y += height;
      if (i < boxes.length - 1) { canvas.put(Math.floor(boxWidth / 2), y, linked(i) ? '▼' : '▽'); y += 1; }
    });
    for (const box of sideBoxes) {
      y += 1; box.x = 0; box.y = y; box.w = boxWidth;
      drawBox(canvas, box, height, styleOf(box));
      const targets = (leaving.get(box.node.id) ?? []).map(edge => labelOf(edge.to));
      const text = [...(targets.length ? [`┄► ${targets.join(', ')}`] : []), ...box.tags, 'supervisor-only'].join(' · ');
      if (boxWidth + 1 < width) canvas.put(boxWidth + 1, y + 1, clipText(text, width - boxWidth - 1));
      y += height;
    }
    return { lines: canvas.lines().map(line => line.trimEnd()), notes: [...foldNotes(), ...supervisorNotes(), legend(true)] };
  };

  return (routable ? horizontal(true) : undefined) ?? horizontal(false) ?? vertical()
    ?? { lines: [], fallbackReason: 'Diagram does not fit this viewport; preserving directed adjacency.' };
}
