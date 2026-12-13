/**
 * `@schemd/layout` — deterministic, label-aware auto-layout for `schemd`.
 *
 * Takes coordinate-free (or existing) `schemd` DSL, assigns semantic left-to-right
 * layers with cycle breaking, runs deterministic barycenter crossing minimization,
 * separates top power rails and bottom ground rails, aligns quantum qubit tracks,
 * spaces columns/rows using `@schemd/core`'s exact Arial text metrics, verifies
 * routability with bounded spacing relaxation, resolves remaining label collisions
 * via `label-pos`, and writes crisp explicit `at (x, y)` coordinates back to source.
 *
 * Pure, integer-grid, source-order tie-broken, zero runtime dependencies.
 *
 * @packageDocumentation
 */
import {
	componentRectangle,
	MAX_SCHEMATIC_SOURCE_CHARACTERS,
	parseSchematic,
	type SchematicComponent,
	type SchematicDiagnostic,
	type SchematicDocument,
	type SchematicFence,
	type SchematicLabelPosition,
	type SchematicNetlist,
	type SchematicRoutingReport,
	type SchematicSheet
} from '@schemd/core';
import {
	auditSchematic,
	diagnoseSchematicStructured,
	type ClassifiedSchematicDiagnostic,
	type LabelOverlap
} from '@schemd/core/diagnostics';
import { patchSchematicSource, type SchematicSourceEdit } from '@schemd/core/format';

/** Configuration knobs for {@link layoutSchematic}. */
export interface LayoutSchematicOptions {
	/** Fence metadata used for validation, label mode, and drafting standard. Defaults to `{ bounds: 'auto', title: 'Schematic' }`. */
	readonly fence?: SchematicFence & { readonly standard?: 'ieee' | 'iec' };
	/** Starting origin in viewBox units. Default: `{ x: 100, y: 120 }`. */
	readonly origin?: { readonly x: number; readonly y: number };
	/** Clear horizontal gap between measured column extents. Default: `80`. */
	readonly columnGap?: number;
	/** Clear vertical gap between measured row extents. Default: `70`. */
	readonly rowGap?: number;
	/** Vertical gap between independent connected sub-graphs. Default: `110`. */
	readonly groupGap?: number;
	/** Grid snap increment in viewBox units (`>= 1`). Default: `10`. */
	readonly snap?: number;
	/** Number of deterministic forward/backward barycenter sweeps. Default: `4`. */
	readonly crossingSweeps?: number;
	/** Orient shunt passives wired directly to ground vertically (`down`). Default: `true`. */
	readonly autoOrient?: boolean;
	/** Apply `label-pos` edits suggested by `checkLabelOverlaps` after routing. Default: `true`. */
	readonly resolveLabels?: boolean;
	/** Bounded spacing relaxation multipliers tried when routing fails for lack of room. Default: `[1, 1.35, 1.75, 2.25]`. */
	readonly relaxScales?: readonly number[];
}

/** One resolved component placement emitted by {@link layoutSchematic}. */
export interface LayoutPlacement {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly layer: number;
	readonly row: number;
	readonly role: 'main' | 'power' | 'ground';
	readonly orientation?: 'down';
}

/** Output returned by {@link layoutSchematic}. */
export type LayoutSchematicResult =
	| {
			readonly ok: false;
			readonly source: string;
			readonly diagnostics: readonly ClassifiedSchematicDiagnostic[];
			readonly placements: readonly LayoutPlacement[];
			readonly relaxationStep: number;
			readonly labelAdjustments: readonly { readonly id: string; readonly labelPos: Exclude<SchematicLabelPosition, 'auto'> }[];
			readonly labelOverlaps: readonly [];
	  }
	| {
			readonly ok: true;
			readonly source: string;
			readonly fence: SchematicFence & { readonly standard?: 'ieee' | 'iec' };
			readonly placements: readonly LayoutPlacement[];
			readonly relaxationStep: number;
			readonly labelAdjustments: readonly { readonly id: string; readonly labelPos: Exclude<SchematicLabelPosition, 'auto'> }[];
			readonly sheet: SchematicSheet;
			readonly netlist: SchematicNetlist;
			readonly rules: readonly SchematicDiagnostic[];
			readonly labelOverlaps: readonly LabelOverlap[];
			readonly routing: SchematicRoutingReport;
			readonly diagnostics: readonly [];
	  };

const DEFAULT_FENCE: SchematicFence = Object.freeze({ bounds: 'auto', title: 'Schematic' });
const DEFAULT_RELAX: readonly number[] = Object.freeze([1, 1.35, 1.75, 2.25]);
const LEFT_KINDS = new Set(['source', 'clock', 'logic', 'prepare']);
const RIGHT_KINDS = new Set(['load', 'meter', 'measure']);
const SHUNT_KINDS = new Set(['resistor', 'capacitor', 'inductor', 'diode']);
const QUANTUM_KINDS = new Set([
	'hadamard', 'cnot', 'qgate', 'xgate', 'ygate', 'zgate', 'sgate', 'sdg', 'tgate', 'tdg',
	'sx', 'phase', 'rx', 'ry', 'rz', 'ugate', 'measure', 'reset', 'prepare', 'swap',
	'control', 'cz', 'cphase', 'toffoli', 'controlled', 'barrier', 'delay'
]);
const CROWDED_SUBCODES = new Set(['overlap', 'wire-against-body', 'wire-against-free-pin', 'wire-no-route', 'wire-too-close']);
const SUBCIRCUIT_OPEN = /^subcircuit\s+[A-Za-z][A-Za-z0-9_-]*\b.*\{\s*$/;
const COMP_HEAD = /^([A-Za-z][A-Za-z0-9_-]*):([A-Za-z][A-Za-z0-9_-]*)((?:\s+"[^"]+")?)\s+(.+)$/;
const HAS_AT = /^at\s+\(/;
const HAS_REL = /^(?:right-of|left-of|above|below|aligned-x|aligned-y)\b/;

const snapTo = (value: number, step: number): number => Math.round(value / step) * step;

/**
 * Give every top-level unplaced/relative component a wide temporary scratch grid
 * coordinate so `parseSchematic` can validate syntax, kinds, options, and ports
 * even when `core`'s single-pass draft layout would crowd a dense cyclic circuit.
 */
function scratchPlaceForParse(source: string): string {
	const lines = source.split('\n');
	let inSub = false;
	let count = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i]!;
		const trimmed = raw.trim();
		if (inSub) {
			if (trimmed === '}') inSub = false;
			continue;
		}
		if (SUBCIRCUIT_OPEN.test(trimmed)) {
			inSub = true;
			continue;
		}
		if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.includes('->')) continue;
		const m = COMP_HEAD.exec(trimmed);
		if (m === null) continue;
		const rest = m[4]!;
		if (HAS_AT.test(rest) || HAS_REL.test(rest)) continue;
		const col = count % 16;
		const row = Math.floor(count / 16);
		count += 1;
		const x = 100 + col * 500;
		const y = 100 + row * 2400 + col * 120;
		lines[i] = `${m[1]}:${m[2]}${m[3]} at (${x}, ${y}) ${rest}`;
	}
	return lines.join('\n');
}

/** Find top-level component IDs directly written in `source` (excluding expanded subcircuit internals). */
function topLevelInfo(source: string): { readonly ids: Set<string>; readonly explicitOrient: Set<string> } {
	const lines = source.split('\n');
	const ids = new Set<string>();
	const explicitOrient = new Set<string>();
	let inSub = false;
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (inSub) {
			if (trimmed === '}') inSub = false;
			continue;
		}
		if (SUBCIRCUIT_OPEN.test(trimmed)) {
			inSub = true;
			continue;
		}
		if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.includes('->')) continue;
		const m = COMP_HEAD.exec(trimmed)!;
		const id = m[2]!;
		ids.add(id);
		if (/\borientation=/.test(m[4]!)) explicitOrient.add(id);
	}
	return { ids, explicitOrient };
}

function classifyRole(c: SchematicComponent): 'main' | 'power' | 'ground' {
	if (c.kind === 'ground') return 'ground';
	if (c.kind === 'power') {
		return c.variant === 'vss' || c.variant === 'negative' ? 'ground' : 'power';
	}
	return 'main';
}

interface BoxSize {
	readonly left: number;
	readonly right: number;
	readonly top: number;
	readonly bottom: number;
}

function measureBox(component: SchematicComponent, orientation?: 'down'): BoxSize {
	const probe =
		orientation !== undefined
			? ({ ...component, x: 0, y: 0, orientation } as SchematicComponent)
			: ({ ...component, x: 0, y: 0 } as SchematicComponent);
	const r = componentRectangle(probe);
	return { left: -r.minX, right: r.maxX, top: -r.minY, bottom: r.maxY };
}

function connectedGroups(ids: readonly string[], undirected: ReadonlyMap<string, readonly string[]>): string[][] {
	const seen = new Set<string>();
	const groups: string[][] = [];
	for (const id of ids) {
		if (seen.has(id)) continue;
		const group: string[] = [];
		const stack = [id];
		seen.add(id);
		while (stack.length > 0) {
			const cur = stack.pop()!;
			group.push(cur);
			for (const next of undirected.get(cur)!) {
				if (!seen.has(next)) {
					seen.add(next);
					stack.push(next);
				}
			}
		}
		groups.push(group);
	}
	return groups;
}

function breakCycles(nodes: readonly string[], directed: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
	const state = new Map<string, 0 | 1 | 2>();
	const dag = new Map<string, string[]>();
	for (const id of nodes) {
		state.set(id, 0);
		dag.set(id, []);
	}
	const visit = (u: string): void => {
		state.set(u, 1);
		for (const v of directed.get(u)!) {
			const s = state.get(v)!;
			if (s === 1) continue; // back-edge dropped for layering
			dag.get(u)!.push(v);
			if (s === 0) visit(v);
		}
		state.set(u, 2);
	};
	for (const id of nodes) if (state.get(id) === 0) visit(id);
	return dag;
}

function computeGroupPlacements(
	doc: SchematicDocument,
	groupIds: readonly string[],
	orderIndex: ReadonlyMap<string, number>,
	byId: ReadonlyMap<string, SchematicComponent>,
	explicitOrient: ReadonlySet<string>,
	startX: number,
	startY: number,
	colGap: number,
	rowGap: number,
	snap: number,
	sweeps: number,
	autoOrient: boolean
): { readonly placements: LayoutPlacement[]; readonly maxY: number } {
	const sorted = [...groupIds].sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
	const inGroup = new Set(sorted);
	const roles = new Map<string, 'main' | 'power' | 'ground'>();
	for (const id of sorted) roles.set(id, classifyRole(byId.get(id)!));

	const mainIds = sorted.filter((id) => roles.get(id) === 'main');
	const powerIds = sorted.filter((id) => roles.get(id) === 'power');
	const groundIds = sorted.filter((id) => roles.get(id) === 'ground');
	const railConnected = new Map<string, string[]>();
	for (const id of sorted) railConnected.set(id, []);

	const directed = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();
	const neighbors = new Map<string, string[]>();
	for (const id of mainIds) {
		directed.set(id, []);
		incoming.set(id, []);
		neighbors.set(id, []);
	}

	const groupConns = doc.connections.filter((cn) => inGroup.has(cn.from.componentId) && inGroup.has(cn.to.componentId));
	for (const cn of groupConns) {
		const a = cn.from.componentId;
		const b = cn.to.componentId;
		if (roles.get(a) === 'main' && roles.get(b) === 'main') {
			directed.get(a)!.push(b);
			incoming.get(b)!.push(a);
			neighbors.get(a)!.push(b);
			neighbors.get(b)!.push(a);
		} else if (roles.get(a) !== 'main' && roles.get(b) === 'main') {
			railConnected.get(a)!.push(b);
		} else if (roles.get(b) !== 'main' && roles.get(a) === 'main') {
			railConnected.get(b)!.push(a);
		}
	}

	// Orient shunt passives wired directly to a ground (and not to another ground) vertically downward.
	const orientDown = new Set<string>();
	if (autoOrient) {
		const touchedByGround = new Set<string>();
		for (const g of groundIds) for (const target of railConnected.get(g)!) touchedByGround.add(target);
		for (const id of mainIds) {
			const c = byId.get(id)!;
			if (!explicitOrient.has(id) && SHUNT_KINDS.has(c.kind) && touchedByGround.has(id)) {
				orientDown.add(id);
			}
		}
	}

	const boxes = new Map<string, BoxSize>();
	for (const id of sorted) boxes.set(id, measureBox(byId.get(id)!, orientDown.has(id) ? 'down' : undefined));

	// Handle degenerate rail-only groups cleanly.
	if (mainIds.length === 0) {
		const placements: LayoutPlacement[] = [];
		let cursorX = startX;
		let bottom = startY;
		for (let i = 0; i < sorted.length; i += 1) {
			const id = sorted[i]!;
			const b = boxes.get(id)!;
			const x = snapTo(cursorX + b.left, snap);
			const y = snapTo(startY + b.top, snap);
			placements.push({ id, x, y, layer: i, row: 0, role: roles.get(id)! });
			cursorX = x + b.right + colGap;
			bottom = Math.max(bottom, y + b.bottom);
		}
		return { placements, maxY: bottom };
	}

	// Longest-path layering on cycle-broken DAG.
	const dag = breakCycles(mainIds, directed);
	const indeg = new Map<string, number>(mainIds.map((id) => [id, 0]));
	for (const [, outs] of dag) for (const v of outs) indeg.set(v, indeg.get(v)! + 1);
	const layerOf = new Map<string, number>(mainIds.map((id) => [id, 0]));
	const queue = mainIds.filter((id) => indeg.get(id) === 0);
	for (let qi = 0; qi < queue.length; qi += 1) {
		const u = queue[qi]!;
		const lu = layerOf.get(u)!;
		for (const v of dag.get(u)!) {
			layerOf.set(v, Math.max(layerOf.get(v)!, lu + 1));
			const rem = indeg.get(v)! - 1;
			indeg.set(v, rem);
			if (rem === 0) queue.push(v);
		}
	}

	// Pin pure sources/inputs left and pure sinks right.
	for (const id of mainIds) {
		const c = byId.get(id)!;
		if (LEFT_KINDS.has(c.kind) && incoming.get(id)!.length === 0) layerOf.set(id, 0);
	}
	const maxLayer = Math.max(...layerOf.values());
	for (const id of mainIds) {
		const c = byId.get(id)!;
		if ((RIGHT_KINDS.has(c.kind) || (c.kind === 'port' && directed.get(id)!.length === 0 && incoming.get(id)!.length > 0)) && directed.get(id)!.length === 0) {
			layerOf.set(id, maxLayer);
		}
	}

	// Place shunt passives below the same layer as their upstream junction/node when they have no outgoing main edges.
	for (const id of orientDown) {
		const ins = incoming.get(id)!;
		if (ins.length === 1 && directed.get(id)!.length === 0) {
			layerOf.set(id, layerOf.get(ins[0]!)!);
		}
	}

	const rawLayers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
	for (const id of mainIds) rawLayers[layerOf.get(id)!]!.push(id);
	const layers = rawLayers.filter((layer) => layer.length > 0);

	// Detect quantum rail layout: keep shunt-free quantum circuits aligned straight along qubit tracks.
	const quantumCount = mainIds.filter((id) => QUANTUM_KINDS.has(byId.get(id)!.kind)).length;
	const isQuantum = quantumCount * 2 >= mainIds.length && quantumCount > 0;

	// Barycenter crossing minimization (fixed sweeps, deterministic source-order tie break).
	const posInLayer = (): Map<string, number> => {
		const pos = new Map<string, number>();
		for (const layer of layers) layer.forEach((id, idx) => pos.set(id, idx));
		return pos;
	};
	const reorderLayer = (layerIdx: number, adjIdx: number): void => {
		const pos = posInLayer();
		const adjSet = new Set(layers[adjIdx]!);
		const score = new Map<string, number>();
		for (const id of layers[layerIdx]!) {
			const hits = neighbors.get(id)!.filter((n) => adjSet.has(n));
			if (hits.length === 0) score.set(id, pos.get(id)!);
			else score.set(id, hits.reduce((sum, n) => sum + pos.get(n)!, 0) / hits.length);
		}
		layers[layerIdx]!.sort((a, b) => score.get(a)! - score.get(b)! || orderIndex.get(a)! - orderIndex.get(b)!);
	};
	for (let s = 0; s < sweeps; s += 1) {
		for (let l = 1; l < layers.length; l += 1) reorderLayer(l, l - 1);
		for (let l = layers.length - 2; l >= 0; l -= 1) reorderLayer(l, l + 1);
	}

	// Compute column widths & x centers.
	const colLeft = layers.map((layer) => Math.max(...layer.map((id) => boxes.get(id)!.left)));
	const colRight = layers.map((layer) => Math.max(...layer.map((id) => boxes.get(id)!.right)));
	const colX: number[] = [];
	let curX = startX;
	for (let l = 0; l < layers.length; l += 1) {
		const cx = snapTo(curX + colLeft[l]!, snap);
		colX.push(cx);
		curX = cx + colRight[l]! + colGap;
	}

	// Reserve top power rail height if any power nodes exist.
	const powerHeight = powerIds.length === 0 ? 0 : Math.max(...powerIds.map((id) => boxes.get(id)!.top + boxes.get(id)!.bottom)) + rowGap;
	const mainStartY = startY + powerHeight;

	// Compute row heights across layers.
	const maxRows = Math.max(...layers.map((l) => l.length));
	const rowTop = Array.from({ length: maxRows }, () => 0);
	const rowBottom = Array.from({ length: maxRows }, () => 0);
	for (const layer of layers) {
		for (let r = 0; r < layer.length; r += 1) {
			const b = boxes.get(layer[r]!)!;
			if (b.top > rowTop[r]!) rowTop[r] = b.top;
			if (b.bottom > rowBottom[r]!) rowBottom[r] = b.bottom;
		}
	}
	const rowY: number[] = [];
	let curY = mainStartY;
	for (let r = 0; r < maxRows; r += 1) {
		const cy = snapTo(curY + rowTop[r]!, snap);
		rowY.push(cy);
		curY = cy + rowBottom[r]! + rowGap;
	}

	const placedX = new Map<string, number>();
	const placedY = new Map<string, number>();
	const placements: LayoutPlacement[] = [];
	let maxY = mainStartY;

	for (let l = 0; l < layers.length; l += 1) {
		const layer = layers[l]!;
		for (let r = 0; r < layer.length; r += 1) {
			const id = layer[r]!;
			const x = colX[l]!;
			let y = rowY[r]!;
			if (isQuantum && layer.length === 1 && maxRows > 1 && incoming.get(id)!.length >= 2) {
				const ys = incoming.get(id)!.map((src) => placedY.get(src)!);
				y = snapTo((Math.min(...ys) + Math.max(...ys)) / 2, snap);
			}
			placedX.set(id, x);
			placedY.set(id, y);
			const b = boxes.get(id)!;
			maxY = Math.max(maxY, y + b.bottom);
			placements.push({
				id,
				x,
				y,
				layer: l,
				row: r,
				role: 'main',
				...(orientDown.has(id) ? { orientation: 'down' as const } : {})
			});
		}
	}

	const placeRail = (ids: readonly string[], role: 'power' | 'ground', yBase: number): void => {
		if (ids.length === 0) return;
		const desired = ids
			.map((id) => {
				const hosts = railConnected.get(id)!;
				const avg = hosts.length === 0 ? startX : hosts.reduce((sum, h) => sum + placedX.get(h)!, 0) / hosts.length;
				return { id, desiredX: snapTo(avg, snap) };
			})
			.sort((a, b) => a.desiredX - b.desiredX || orderIndex.get(a.id)! - orderIndex.get(b.id)!);
		let prevRight = -Infinity;
		for (let i = 0; i < desired.length; i += 1) {
			const { id, desiredX } = desired[i]!;
			const b = boxes.get(id)!;
			const x = snapTo(Math.max(desiredX, prevRight + colGap + b.left), snap);
			const y = snapTo(yBase + b.top, snap);
			prevRight = x + b.right;
			maxY = Math.max(maxY, y + b.bottom);
			placements.push({ id, x, y, layer: i, row: role === 'power' ? -1 : maxRows, role });
		}
	};

	placeRail(powerIds, 'power', startY);
	placeRail(groundIds, 'ground', maxY + rowGap);
	return { placements, maxY };
}

/**
 * Compute and write back a clean, deterministic, label-aware schematic layout.
 * Preserves comments, blank lines, subcircuit definitions, labels, colors, and options.
 */
export function layoutSchematic(source: string, options: LayoutSchematicOptions = {}): LayoutSchematicResult {
	const fence = options.fence ?? DEFAULT_FENCE;
	const originX = options.origin?.x ?? 100;
	const originY = options.origin?.y ?? 120;
	const baseColGap = options.columnGap ?? 80;
	const baseRowGap = options.rowGap ?? 70;
	const baseGroupGap = options.groupGap ?? 110;
	const snap = Math.max(1, Math.round(options.snap ?? 10));
	const sweeps = options.crossingSweeps ?? 4;
	const autoOrient = options.autoOrient ?? true;
	const resolveLabels = options.resolveLabels ?? true;
	const relaxScales = options.relaxScales ?? DEFAULT_RELAX;

	// Reject oversized input before rewriting it. Only the scratch pass may use
	// extra space for generated coordinates. The final audit uses the original fence.
	const budget = fence.limits?.sourceCharacters ?? MAX_SCHEMATIC_SOURCE_CHARACTERS;
	const scratch = source.length > budget ? source : scratchPlaceForParse(source);
	const parseFence: SchematicFence = {
		...fence,
		bounds: 'auto',
		...(source.length <= budget && scratch.length > budget
			? { limits: { ...fence.limits, sourceCharacters: scratch.length } }
			: {})
	};
	const preDiags = diagnoseSchematicStructured(scratch, parseFence);
	const nonCrowd = preDiags.filter((d) => !CROWDED_SUBCODES.has(d.subcode));
	if (nonCrowd.length > 0) {
		return { ok: false, source, diagnostics: preDiags, placements: [], relaxationStep: 0, labelAdjustments: [], labelOverlaps: [] };
	}
	const info = topLevelInfo(source);
	const doc = parseSchematic(scratch, parseFence);
	const topComponents = doc.components.filter((c) => info.ids.has(c.id));
	const byId = new Map(topComponents.map((c) => [c.id, c]));
	const orderIndex = new Map(topComponents.map((c, i) => [c.id, i]));
	const topIds = topComponents.map((c) => c.id);
	const undirected = new Map<string, string[]>(topIds.map((id) => [id, []]));
	for (const cn of doc.connections) {
		const a = cn.from.componentId;
		const b = cn.to.componentId;
		if (byId.has(a) && byId.has(b)) {
			undirected.get(a)!.push(b);
			undirected.get(b)!.push(a);
		}
	}
	const groups = connectedGroups(topIds, undirected);

	let lastSource = source;
	let lastPlacements: LayoutPlacement[] = [];
	let lastDiags: readonly ClassifiedSchematicDiagnostic[] = [];

	for (let step = 0; step < relaxScales.length; step += 1) {
		const scale = relaxScales[step]!;
		const colGap = Math.round(baseColGap * scale);
		const rowGap = Math.round(baseRowGap * scale);
		const groupGap = Math.round(baseGroupGap * scale);
		const allPlacements: LayoutPlacement[] = [];
		let curY = originY;
		for (const group of groups) {
			const res = computeGroupPlacements(doc, group, orderIndex, byId, info.explicitOrient, originX, curY, colGap, rowGap, snap, sweeps, autoOrient);
			allPlacements.push(...res.placements);
			curY = snapTo(res.maxY + groupGap, snap);
		}

		const edits: SchematicSourceEdit[] = [];
		for (const p of allPlacements) {
			edits.push({ op: 'move-component', id: p.id, x: p.x, y: p.y });
			if (p.orientation !== undefined) edits.push({ op: 'set-option', id: p.id, key: 'orientation', value: p.orientation });
		}
		let candidate = patchSchematicSource(source, edits);
		let audited = auditSchematic(candidate, fence);
		lastSource = candidate;
		lastPlacements = allPlacements;
		if (!audited.ok) {
			lastDiags = audited.diagnostics;
			if (audited.diagnostics.every((d) => CROWDED_SUBCODES.has(d.subcode))) continue;
			return { ok: false, source: candidate, diagnostics: audited.diagnostics, placements: allPlacements, relaxationStep: step, labelAdjustments: [], labelOverlaps: [] };
		}

		const labelAdjustments: { readonly id: string; readonly labelPos: Exclude<SchematicLabelPosition, 'auto'> }[] = [];
		if (resolveLabels && audited.labelOverlaps.length > 0) {
			const tried = new Set<string>();
			const prev = candidate;
			for (const overlap of audited.labelOverlaps) {
				const id = overlap.subject.owner;
				if (overlap.suggestedLabelPos === undefined || tried.has(id) || !byId.has(id)) continue;
				tried.add(id);
				candidate = patchSchematicSource(candidate, [{ op: 'set-option', id, key: 'label-pos', value: overlap.suggestedLabelPos }]);
				labelAdjustments.push({ id, labelPos: overlap.suggestedLabelPos });
			}
			const reaudited = auditSchematic(candidate, fence);
			if (reaudited.ok) audited = reaudited;
			else {
				candidate = prev;
				labelAdjustments.length = 0;
			}
		}

		return {
			ok: true,
			source: candidate,
			fence,
			placements: allPlacements,
			relaxationStep: step,
			labelAdjustments,
			sheet: audited.sheet,
			netlist: audited.netlist,
			rules: audited.rules,
			labelOverlaps: audited.labelOverlaps,
			routing: audited.routing,
			diagnostics: []
		};
	}

	return {
		ok: false,
		source: lastSource,
		diagnostics: lastDiags,
		placements: lastPlacements,
		relaxationStep: relaxScales.length - 1,
		labelAdjustments: [],
		labelOverlaps: []
	};
}
