import { diagnoseSchematicStructured } from '@schemd/core/diagnostics';
import { describe, expect, it, vi } from 'vitest';
import { buildNetlist, compileSchematic, parseSchematic } from '@schemd/core';
import { layoutSchematic } from '../src/index.js';

vi.mock('@schemd/core', { spy: true });
vi.mock('@schemd/core/diagnostics', { spy: true });

describe('@schemd/layout', () => {
	it('lays out a coordinate-free RC filter with shunt capacitor down and ground rail below', () => {
		const source = [
			'// RC low-pass filter',
			'source:VIN "V_{in}" #blue [type=voltage-ac]',
			'resistor:R1 "1 k\\Omega" #amber',
			'junction:VOUT "V_{out}" #cyan',
			'capacitor:C1 "100 nF" #cyan',
			'power:VDD "5 V" #emerald [type=vdd]',
			'power:VSS "0 V" #slate [type=vss]',
			'ground:GND #slate',
			'load:L1 "Load" #purple [type=lamp]',
			'',
			'VIN.positive -> R1.in #blue [ortho]',
			'R1.out -> VOUT.node #amber [ortho]',
			'VOUT.node -> C1.in #cyan [ortho]',
			'VOUT.node -> L1.in #purple [ortho]',
			'C1.out -> GND.in #slate [ortho]',
			'L1.out -> VSS.in #slate [ortho]',
			'VDD.in -> R1.in #emerald [ortho]',
			'VIN.negative -> GND.in #slate [ortho]'
		].join('\n');

		const first = layoutSchematic(source);
		const second = layoutSchematic(source);
		expect(first).toEqual(second); // deterministic
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.source).toContain('// RC low-pass filter');
			expect(first.labelOverlaps).toEqual([]);
			const byId = new Map(first.placements.map((p) => [p.id, p]));
			expect(byId.get('VIN')!.x).toBeLessThan(byId.get('R1')!.x);
			expect(byId.get('C1')!.orientation).toBe('down');
			expect(byId.get('VDD')!.y).toBeLessThan(byId.get('R1')!.y);
			expect(byId.get('GND')!.y).toBeGreaterThan(byId.get('C1')!.y);
			expect(byId.get('L1')!.x).toBeGreaterThan(byId.get('VOUT')!.x);
			const compiled = compileSchematic(first.source, first.fence);
			expect(buildNetlist(compiled.document).nets).toHaveLength(first.netlist.nets.length);
		}
	});

	it('handles cyclic feedback graphs, multiple disconnected groups, ports, and crossing sweeps', () => {
		const source = [
			'port:IN "IN" #blue',
			'and:G1 "G1" #blue',
			'or:G2 "G2" #cyan',
			'port:OUT "OUT" #emerald',
			'ground:G_ONLY #slate',
			'resistor:ISO1 "1 k" #amber',
			'resistor:ISO2 "2 k" #amber',
			'',
			'IN.out -> G1.in1 #blue [ortho]',
			'G1.out -> G2.in1 #blue [ortho]',
			'G2.out -> G1.in2 #cyan [ortho]',
			'G2.out -> OUT.in #emerald [ortho]',
			'ISO1.out -> ISO2.in #amber [ortho]'
		].join('\n');

		const res = layoutSchematic(source, { autoOrient: false, origin: { x: 80, y: 100 }, snap: 20, crossingSweeps: 2 });
		expect(res.ok).toBe(true);
		if (res.ok) {
			const byId = new Map(res.placements.map((p) => [p.id, p]));
			expect(byId.get('OUT')!.x).toBeGreaterThan(byId.get('IN')!.x);
			expect(byId.get('G_ONLY')!.role).toBe('ground');
			expect(byId.get('G_ONLY')!.x % 20).toBe(0);
		}
	});

	it('centers multi-input quantum gates on straight horizontal qubit rails', () => {
		const source = [
			'prepare:Q0 "|0\\rangle" #purple',
			'prepare:Q1 "|0\\rangle" #purple',
			'hadamard:H0 "H" #purple',
			'cnot:CX "CNOT" #purple [fit=wires]',
			'measure:M0 #cyan',
			'measure:M1 #cyan',
			'',
			'Q0.out -> H0.in #purple [ortho quantum]',
			'H0.out -> CX.in1 #purple [ortho quantum]',
			'Q1.out -> CX.in2 #purple [ortho quantum]',
			'CX.out1 -> M0.in #cyan [ortho quantum]',
			'CX.out2 -> M1.in #cyan [ortho quantum]'
		].join('\n');

		const res = layoutSchematic(source, { fence: { bounds: 'auto', title: 'Bell', labels: 'both' } });
		expect(res.ok).toBe(true);
		if (res.ok) {
			const byId = new Map(res.placements.map((p) => [p.id, p]));
			const mid = (byId.get('Q0')!.y + byId.get('Q1')!.y) / 2;
			expect(Math.abs(byId.get('CX')!.y - mid)).toBeLessThanOrEqual(5);
		}
	});

	it('preserves subcircuit blocks, already-placed/relative components, and explicit orientations', () => {
		const source = [
			'subcircuit unit {',
			'  resistor:R0 "1 k" at (0, 0) #amber',
			'  expose a = R0.in',
			'}',
			'unit:U1 at (500, 400)',
			'resistor:R1 "1 k" at (80, 100) #amber [orientation=right]',
			'ground:G1 below R1 by 100 #slate',
			'ground:G2 at (260, 260) #slate',
			'R1.out -> G1.in #amber [ortho]',
			'R1.in -> U1.a #blue [ortho]',
			'G1.in -> G2.in #slate [ortho]'
		].join('\n');
		const res = layoutSchematic(source);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.source).toContain('subcircuit unit {');
			expect(res.source).toContain('orientation=right');
		}
	});

	it('handles invalid syntax, tight fixed bounds, spacing relaxation, and label-pos repair', () => {
		const badSyntax = layoutSchematic('resistor:R1 #amber\nR1.nope -> R1.in #amber');
		expect(badSyntax.ok).toBe(false);
		expect(badSyntax.diagnostics[0]?.subcode).toBe('invalid-port');

		// Non-crowd error (fixed bounds too small) returns immediately without exhausting relax scales.
		const tinyBounds = layoutSchematic(
			'resistor:R1 "1 k" #amber\nresistor:R2 "2 k" #amber\nR1.out -> R2.in #amber [ortho]',
			{ fence: { bounds: { width: 120, height: 120 }, title: 'Tiny' } }
		);
		expect(tinyBounds.ok).toBe(false);
		expect(tinyBounds.relaxationStep).toBe(0);

		// Negative gap causes overlap on first step, then relaxes cleanly on second step.
		const relaxed = layoutSchematic(
			'resistor:R1 "1" #amber\nresistor:R2 "2" #amber\nR1.out -> R2.in #amber [ortho]',
			{ columnGap: -120, relaxScales: [1, -1] }
		);
		expect(relaxed.ok).toBe(true);
		expect(relaxed.relaxationStep).toBe(1);

		// Exhausting all relaxScales returns ok: false.
		const exhausted = layoutSchematic(
			'resistor:R1 "1" #amber\nresistor:R2 "2" #amber\nR1.out -> R2.in #amber [ortho]',
			{ columnGap: -120, relaxScales: [1] }
		);
		expect(exhausted.ok).toBe(false);

		// Trigger label-pos auto-repair when a resistor has label-pos=right hitting its own straight wire.
		const repairable = layoutSchematic(
			'resistor:R1 "100 k\\Omega" #amber [label-pos=right]\nresistor:R2 "200" #amber\nR1.out -> R2.in #amber [line]',
			{ resolveLabels: true }
		);
		expect(repairable.ok).toBe(true);
		if (repairable.ok) {
			expect(repairable.labelAdjustments).toEqual([{ id: 'R1', labelPos: 'top' }]);
			expect(repairable.labelOverlaps).toEqual([]);
		}

		// Two resistors sharing ground connected to an unshifted ground rail & empty-layer guard via explicit sink jump.
		const withSinkJump = layoutSchematic(
			'source:V1 "5V" #blue\nresistor:R1 "1k" #amber\nresistor:R2 "2k" #amber\nload:L1 "L" #purple\nground:G1 #slate\nground:G2 #slate\nV1.positive -> R1.in #blue [ortho]\nR1.out -> R2.in #amber [ortho]\nV1.positive -> L1.in #purple [ortho]\nR1.out -> G1.in #slate [ortho]\nR2.out -> G2.in #slate [ortho]',
			{ columnGap: 100, rowGap: 90, groupGap: 120 }
		);
		expect(withSinkJump.ok).toBe(true);

		// Diamond DAG exercises longest-path skip (A->C shorter than A->B->C).
		const diamond = layoutSchematic(
			[
				'resistor:A "A" #amber',
				'resistor:B "B" #amber',
				'resistor:C "C" #amber',
				'A.out -> B.in #amber [ortho]',
				'B.out -> C.in #amber [ortho]',
				'A.out -> C.in #amber [ortho]'
			].join('\n')
		);
		expect(diamond.ok).toBe(true);

		// Label-pos repair rolls back safely if moving the label to 'top' exceeds tight fixed canvas bounds.
		const rollback = layoutSchematic(
			'resistor:R1 "100 k\\Omega" #amber [label-pos=right]\nresistor:R2 "200" #amber\nR1.out -> R2.in #amber [line]',
			{ fence: { bounds: { width: 520, height: 140 }, title: 'TightTop' }, origin: { x: 40, y: 12 }, resolveLabels: true }
		);
		expect(rollback.ok).toBe(true);
		if (rollback.ok) expect(rollback.labelAdjustments).toEqual([]);

		// Non-declaration line inside scratch parser is gracefully passed to diagnostics.
		expect(layoutSchematic('not a valid line').ok).toBe(false);
	});

	it('charges the source limit to input and output, excluding temporary coordinates', () => {
		const run = (sourceCharacters: number, source = 'resistor:R1 #blue') =>
			layoutSchematic(source, { origin: { x: 0, y: 0 }, fence: { title: 'T', limits: { sourceCharacters } } });
		expect(run(29)).toMatchObject({ ok: true, source: 'resistor:R1 at (50, 40) #blue' });
		expect(run(28)).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringContaining('28 character') }] });
		expect(run(29, '                    resistor:R1 #blue')).toMatchObject({ ok: false, placements: [] });
		expect(layoutSchematic('resistor:R1 #blue\nresistor:R2 #blue', {
			fence: { title: 'T', limits: { components: 1, sourceCharacters: 60 } }
		})).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringContaining('component') }] });
	});

	it('forwards fence.standard across scratch parsing, layout measurement, and audit', () => {
		const source = [
			'and:G1 "AND" #blue',
			'resistor:R1 "10 k\\Omega" #amber',
			'G1.out -> R1.in #blue [ortho]'
		].join('\n');

		const fence = { bounds: { width: 1000, height: 800 }, title: 'IEC Sheet', labels: 'both', standard: 'iec' } as const;
		vi.clearAllMocks();
		const res = layoutSchematic(source, { fence });
		const scratchFence = { ...fence, bounds: 'auto' };
		expect(diagnoseSchematicStructured).toHaveBeenCalledWith(expect.stringContaining('at (100, 100)'), scratchFence);
		expect(parseSchematic).toHaveBeenCalledWith(expect.stringContaining('at (100, 100)'), scratchFence);
		expect(res).toMatchObject({ ok: true, fence });
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.fence.standard).toBe('iec');
			const compiled = compileSchematic(res.source, res.fence);
			expect(compiled.svg).toContain('<svg');

			// On @schemd/core >= 1.7.0, parseSchematic propagates fence.standard to resistors and gates.
			const probe = parseSchematic(
				'resistor:R1 at (100, 100) #amber',
				{ bounds: 'auto', title: 'Probe', standard: 'iec' } as Parameters<typeof parseSchematic>[1]
			);
			if ((probe.components[0] as { standard?: string }).standard === 'iec') {
				expect(compiled.svg).toContain('width="52" height="20"');
				const invalid = layoutSchematic(source, {
					fence: { bounds: 'auto', title: 'Bad Std', standard: 'bogus' as 'iec' }
				});
				expect(invalid.ok).toBe(false);
			}
		}
	});
});
