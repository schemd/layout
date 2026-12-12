# @schemd/layout

Zero-dependency, deterministic, label-aware auto-layout pass for `schemd`.

Turns coordinate-free (or existing) `schemd` DSL into readable, routable explicit `at (x, y)` declarations while preserving comments, labels, colors, subcircuit blocks, and options.

## Usage

```ts
import { layoutSchematic } from '@schemd/layout';

const result = layoutSchematic(`
source:VIN "V_{in}" #blue [type=voltage-ac]
resistor:R1 "1 k\\Omega" #amber
capacitor:C1 "100 nF" #cyan
ground:GND #slate

VIN.positive -> R1.in #blue [ortho]
R1.out -> C1.in #amber [ortho]
C1.out -> GND.in #slate [ortho]
VIN.negative -> GND.in #slate [ortho]
`);

if (result.ok) {
  console.log(result.source);
}
```

## What it does

- Splits independent connected sub-graphs into stacked bands.
- Assigns semantic layers (sources/inputs left, longest-path topological flow with deterministic cycle breaking, loads/sinks right, power rails above, ground rails below).
- Aligns multi-input quantum gates centered across horizontal qubit tracks.
- Minimizes edge crossings with bounded forward/backward barycenter sweeps (source-order tie breaking).
- Orients shunt passives wired directly to ground vertically (`orientation=down`) unless explicitly oriented.
- Spaces columns and rows using `@schemd/core`'s exact Arial glyph metrics (`componentRectangle`).
- Verifies routability via `auditSchematic` with deterministic spacing relaxation and automatic `label-pos` collision repair.

## Development and releases

Use Node.js 24 or newer and Bun 1.4.5. Run `bun ci`, `bun run check`, `bun run build`,
`bun run test:coverage` and `node scripts/check-package.mjs` to verify a checkout.

Push a tag matching the manifest (for example, `v0.1.0`) on a commit from `main`
with a corresponding changelog section. GitHub Actions tests the installed package
on Linux, macOS and Windows with Node.js 24 and 26. After verification, `ci.yml`
publishes the verified tarball via npm trusted publishing and creates a GitHub release.

If npm needs initial authorization before trusted publishing is available, the
`v0.1.0` publish step alone accepts an optional `NPM_BOOTSTRAP_TOKEN` Actions
secret. Remove it after the first release and authorize GitHub Actions for this
repository's `ci.yml` in npm's trusted publisher settings.
