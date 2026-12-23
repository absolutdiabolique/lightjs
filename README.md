# lightjs

Real-time spectral caustics in the browser, on the GPU (WebGL2, no build step, no dependencies).

## ▶ Live demo

[![Glass drops casting rainbow caustics](assets/caustics.jpg)](https://absolutdiabolique.github.io/lightjs/demo/caustics.html)

**[Open the 3D spectral caustics demo →](https://absolutdiabolique.github.io/lightjs/demo/caustics.html)**

Glass drops, orbs, a prism, rippled glass (pool light) and a glass ring, path-traced with dispersive caustics. Drag to orbit; the image refines over a few seconds. Needs a browser with WebGL2 (any current desktop browser).

## Use

```js
import { CausticRenderer, Drop, Sphere, SF11 } from './src/index.js';

const r = new CausticRenderer(canvas, { glass: SF11, dispersionScale: 3, lightElevation: 30 });
r.add(new Sphere({ center: [0, 0.8, 0], radius: 0.8 }));
r.add(new Drop({ top: [1, 5, -2], tip: [0.5, 0.05, 0], r1: 0.9, r2: 0.06, bend: [-0.5, 0, 0.4], wobble: 0.05 }));
r.start();
```

- **Primitives:** `Sphere`, `RoundBox`, `Drop` (bent, lumpy rounded cone), `Prism`, `Torus`, `RippleSlab`. Up to 8, smoothly blended.
- **Glasses:** `BK7`, `FusedSilica`, `SF11`, `Water`, `Diamond` (real Sellmeier dispersion), or `dielectric(n)`.

## How it works

1. **Photon pass.** A grid of rays from a directional light is traced through the glass at one wavelength per pass, swept across the spectrum. Each ray handles refraction, Fresnel loss and dozens of total internal reflections.
   - The landing points are rasterised onto the floor as a mesh, with intensity = source area / landed area. This gives sharp caustics without photon noise.
   - Triangles whose corners took different paths are dropped, so silhouettes stay clean.
2. **Camera pass.** A spectral path tracer refracts each sample at its own wavelength, so the glass disperses every colour differently. Light that never refracts carries the whole spectrum at once, which keeps the floor and reflections free of colour noise. The tracer also does thin-lens depth of field and lights the floor from the caustic map.
3. **Post.** Bloom, lens chromatic aberration, ACES tone mapping, vignette and film grain.

Both passes accumulate progressively. Caustics don't depend on the camera, so orbiting keeps them; only the camera image restarts.

## Performance

The renderer is built to hold 120 fps or more on an Apple M-series Mac at full resolution.

- **Baked distance field.** The scene's signed distance field is baked into a 3D texture once per scene change. Rays take large steps through the texture and switch to the exact field only near surfaces.
- **Tight ray clipping.** Every primitive has its own bounding box. Rays that miss them all skip glass entirely, and far primitives are skipped when evaluating the field.
- **One field evaluation per loop.** Both tracers are written as a small state machine (march, normal, bounce), so the shader has a single call site for the field. That keeps it compact and coherent on the GPU, about 2× faster than separate loops.
- **Frame budget.** `targetFps` (default 120) sets a budget, and the measured frame interval picks a quality level each frame:
  - the camera pass traces one pixel per 2×2, 3×3 or 4×4 block per frame (interleaved, with an upsampled preview until every pixel has a sample);
  - the photon pass is spread over up to 8 frames.

  Still images converge to the same full-resolution result.

Measured on a Mac mini (Apple M6) at 1630×907, uncapped:

| Scene | Still | Orbiting |
| --- | --- | --- |
| Drops | 171 fps | 166 fps |
| Orbs | 284 fps | 333 fps |
| Prism | 201 fps | 277 fps |
| Rippled glass | 183 fps | 211 fps |
| Ring | 259 fps | 328 fps |

With motion turned on, drops run at 147 fps and rippled glass at 160 fps.

A browser draws at most once per display refresh, so on a 60 Hz screen the demo shows 60 fps. To see the real frame rate, tick **Uncapped frame rate (benchmark)** in the demo, which renders back to back.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `targetFps` | `120` | Frame budget. `0` renders full quality every frame. |
| `uncapped` | `false` | Render back to back instead of once per display refresh (benchmarking). |
| `traceDivisor` | `'auto'` | Or `1`–`4`: trace one pixel per n×n block per frame. |
| `photonSlices` | `'auto'` | Or `1`–`8`: frames one photon pass is spread over. |
| `sdfVoxels` | `8e6` | Voxel budget of the baked distance field. |
| `renderScale` | `1` | Internal resolution relative to the canvas. |
| `photonGrid` | `448` | Photon rays per side of the light grid. |

`stats.fps`, `stats.divisor` and `stats.slices` report the frame rate and the current quality level.

## Running locally

Serve the folder and open the demo:

```bash
python3 -m http.server 8173
```

Then open `http://localhost:8173/demo/caustics.html`. `npm test` checks the glass catalogue (n_d, Abbe numbers) and the colour matching functions.

## Limits

- One glass material per scene, one directional light, and a single floor plane that receives caustics.
- Glass doesn't receive caustics from other glass, and light the glass sends upward is lost.
- `dispersionScale` can exaggerate dispersion for visibility. The demo labels it whenever it isn't at the real value.
- WebGL2 with `EXT_color_buffer_float` is required, which every current desktop browser supports.

## Layout

```
src/
  index.js              public API
  caustics/
    CausticRenderer.js  renderer
    glsl.js             its GLSL
    primitives.js       glass shapes
  materials.js color.js gl.js
demo/   caustics.html
test/   materials.test.js (node --test)
assets/ preview image for this README
```
