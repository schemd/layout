# @schemd/layout

Zero-dependency, deterministic, label-aware auto-layout pass for `schemd`.

[Automatic circuit layout](https://schemd.johnowolabiidogun.dev/packages/layout) · [Component placement](https://schemd.johnowolabiidogun.dev/docs/latest/placement) · [Circuit playground](https://schemd.johnowolabiidogun.dev/playground)

Turns coordinate-free (or existing) `schemd` DSL into readable, routable explicit `at (x, y)` declarations while preserving comments, labels, colors, subcircuit blocks, and options.

Layout preserves `fence.standard`. Use `@schemd/core` 1.7.0 or later for IEC measurement and rendering. The source character limit applies to the input and final drawing. Temporary placement coordinates have a separate bounded allowance.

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

Push a tag matching the manifest (for example, `v0.1.1`) on a commit from `main`
with a corresponding changelog section. GitHub Actions tests the installed package
on Linux x64, Linux ARM64, Intel macOS and Windows x64 with Node.js 24 and 26.
All eight combinations must pass before `Verify` can succeed. After verification,
`ci.yml` publishes the tarball via npm trusted publishing and creates a GitHub release.

Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
for GitHub Actions with organization `schemd`, repository `layout` and workflow
filename `ci.yml`. Leave the environment blank and allow direct `npm publish`.
