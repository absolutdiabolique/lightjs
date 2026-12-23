# lightjs

Real-time spectral caustics in the browser, on the GPU (WebGL2, no build step, no dependencies).

## ▶ Live demo

[![A coloured glass still life: a twisted cobalt vase, a cranberry wine glass, a quartz cluster, glass fruit, a diamond and cut stones, casting coloured caustics](assets/gallery.jpg)](https://absolutdiabolique.github.io/lightjs/demo/)

[![Diamonds and cut stones on a dark floor: a round brilliant, emerald cuts, a ruby, a sapphire and an amethyst cluster](assets/jewels.jpg)](https://absolutdiabolique.github.io/lightjs/demo/)

**[Open the 3D spectral caustics demo →](https://absolutdiabolique.github.io/lightjs/demo/)**

Scenes:

- **Coloured glass gallery** (the default): sixteen pieces, among them a twisted cobalt vase, a cranberry wine glass, a quartz cluster, amber and uranium-green fruit, marbles, a diamond and cut stones. Tinted glass throws coloured caustics.
- **Jewels**: diamonds with real dispersion, a ruby, a sapphire, an emerald, citrine, amethyst, aquamarine and rose stones, and an amethyst cluster, on a dark glossy floor under an overhead diffuser.
- Glass drops, orbs, a prism, rippled glass (pool light), a glass ring, a diamond-cut tumbler and a ten-piece clear glass still life.

All of them are path-traced with dispersive caustics. Drag to orbit; the image refines over a few seconds. Needs a browser with WebGL2 (any current desktop browser).

The light reaching the floor can come from either of two engines (the demo's **Light engine** menu): **photon tracing** (rays, the default) or **wave optics** (no rays: the light is a wave pushed through the scene, so diffraction and interference appear on their own; see [Wave optics](#wave-optics-no-rays)).

## Use

```js
import { CausticRenderer, Drop, Sphere, SF11 } from './src/index.js';

const r = new CausticRenderer(canvas, { glass: SF11, dispersionScale: 3, lightElevation: 30 });
r.add(new Sphere({ center: [0, 0.8, 0], radius: 0.8 }));
r.add(new Drop({ top: [1, 5, -2], tip: [0.5, 0.05, 0], r1: 0.9, r2: 0.06, bend: [-0.5, 0, 0.4], wobble: 0.05 }));
r.start();
```

- **Primitives:** `Sphere`, `RoundBox`, `Drop` (bent, lumpy rounded cone), `Prism`, `Torus`, `RippleSlab`, `CutGlass`, `Goblet`, `GlassFruit`, `Gem`, `Vase`, `Crystals`. Up to 16, smoothly blended (`smooth`, `0` keeps them apart).
- **Coloured glass and mixed materials.** Every primitive takes `color`, `density` and `glass`:

  ```js
  r.add(new Vase({ center: [-1.8, 0, -1.5], height: 3.3, radius: 0.92, color: [0.16, 0.32, 1], density: 5 }));
  r.add(new Gem({ center: [0.4, 1.7], size: 0.48, glass: Diamond }));
  r.add(new Gem({ center: [1.5, 1.3], size: 0.42, cut: 'emerald', color: [0.2, 0.9, 0.42], density: 2.5 }));
  ```
  - `color` is the colour white light takes after crossing one scene unit of the glass, and `density` multiplies its strength. It is spread over the spectrum as absorption bands (Beer–Lambert), so the photon pass, the camera pass and the wave engine all colour light by the glass's thickness. Thick parts glow deeper and the caustics are coloured.
  - `glass` gives a primitive its own material. A scene can mix up to four glasses (`Diamond` stones beside BK7 glassware, say).
  - Which glass a ray enters is looked up in a second baked texture, holding the nearest primitive per voxel.
- **`Gem`** is a cut stone. `cut: 'brilliant'` is a round brilliant (57 facets, ideal proportions: table 57 %, crown 34.5°, pavilion 40.75°). `cut: 'emerald'` is a step cut with three crown and three pavilion steps and corners cut at 45°.
  - It rests on the floor by itself: give `center` as `[x, z]`. By default a brilliant lies on a pavilion facet; tilt it with `rotation` or turn it with `spin`.
  - Its distance is the largest of its facet planes, so facets are perfectly flat and edges sharp. Space is folded by the gem's symmetry, so the shader only evaluates one wedge's planes (5 for the brilliant).
- **`Vase`** is a blown baluster vase, open at the top. Its outside is fluted with rounded ribs that twist up the vase (`ribs`, `rib`, `twist`), while its inside stays smooth, so every rib acts as a lens. **`Crystals`** is a quartz cluster: `count` hexagonal points with six-faced tips (faces at 38° to the axis, as in quartz), leaning out by up to `spread` degrees.
- **`CutGlass`** is a pressed-glass tumbler: an open, slightly flared cup with a thick base, covered in faceted diamond studs, with a band of smaller diamonds and a smooth rim. Its facets scatter light into a lattice of rainbow sparkles.

  ```js
  r.add(new CutGlass({ center: [0, 0, 0], height: 2.6, radius: 1, flare: 1.12, cells: 22, depth: 0.3 }));
  ```
  `cells` is the number of diamonds around; `depth` is the stud height as a fraction of a diamond's width; `wall` and `base` set the glass thickness.
- **`Goblet`** is a stemmed wine glass: a thin tulip-shaped bowl, a stem with a knop and a round foot. **`GlassFruit`** is a solid glass apple or pear with a dimple at each end, soft lobes and a curved stem.

  ```js
  r.add(new Goblet({ center: [-1.2, 0, -1], height: 3, bowlRadius: 0.82, bowlDepth: 1 }));
  r.add(new GlassFruit({ kind: 'pear', center: [0.1, 0.6, -0.4], size: 0.48 }));
  ```
- **Glasses:** `BK7`, `FusedSilica`, `SF11`, `Water`, `Diamond` (real Sellmeier dispersion), or `dielectric(n)`.
- **Light engine:** `r.transport = 'waves'` switches the floor's light from photon tracing to wave optics.

## How it works

1. **Photon pass.** A grid of rays from the key light is traced through the glass at one wavelength per pass, swept across the spectrum. Each ray handles refraction, Fresnel loss, spectral absorption and dozens of total internal reflections.
   - The landing points are rasterised onto the floor as a mesh, with intensity = source area / landed area. This gives sharp caustics without photon noise.
   - Triangles whose corners took different paths are dropped, so silhouettes stay clean.
   - The light has a real angular size. Each pass leaves from a different point of its disc, so shadows and caustics are sharp where glass touches the floor and soften with height, as under a real lamp.
2. **Camera pass.** A spectral path tracer refracts each sample at its own wavelength, so the glass disperses every colour differently. Light that never refracts carries the whole spectrum at once, which keeps the floor and reflections free of colour noise. The tracer also does thin-lens depth of field.
   - **Wavelengths by importance.** Wavelengths are drawn in proportion to the sum of the eye's red, green and blue responses. This is one-sample multiple importance sampling over the three channels, so light the eye barely sees is rarely traced and no sample's colour weight exceeds 3. The photon and wave passes draw from the same distribution.
   - **Spread in space and time.** Neighbouring pixels start at evenly spread points of the spectrum (an R2 low-discrepancy pattern) and each walks it by the golden ratio from frame to frame, so any small patch covers the whole spectrum within a few samples.
3. **Floor.** A matte, slightly mottled base under a rough clear coat:
   - the key light arrives through the caustic map, and its highlight on the coat is evaluated directly (no fireflies);
   - one more path per sample brings in the room's light, blocked and tinted by the glass in its way, which gives soft contact shadows. Coat reflections show the glass at grazing angles.
   - the coat's reflection direction comes either from its GGX lobe or from the room's two soft boxes, combined by multiple importance sampling (balance heuristic), so their reflections on the floor converge without waiting for the lobe to find them.
4. **Glass.** Real Sellmeier dispersion, Fresnel reflection, a faint spectral tint (a little more absorption in the red and violet) that shows in thick glass, and per-primitive colour and material (see [Use](#use)).
5. **Noise reduction** (`denoise`). While samples are few, single-wavelength samples leave rainbow speckle. Colour is filtered at half resolution and put back on each pixel's own brightness, so detail stays sharp. The filter is an edge-avoiding à-trous wavelet filter, guided by brightness and by an estimate of each pixel's colour noise. Real colour, like a prism's rainbow, changes smoothly between neighbouring pixels while noise jumps at random, so real colour edges and gradients survive. In the first frames after the view changes, most pixels are stretched from a few traced ones into smooth blobs, so the noise is also measured from blob to blob. That turns the coloured chunks neutral (on the tumbler, the first frame's colour error drops by half). The filter is wide at first and narrows as samples build up; from 256 samples per pixel it is off, and the converged image is untouched. `'full'` also smooths brightness while the image is very noisy.
6. **Post.** Bloom, lens chromatic aberration, ACES tone mapping, vignette and film grain.

Both passes accumulate progressively. Caustics don't depend on the camera, so orbiting keeps them; only the camera image restarts.

## Wave optics (no rays)

[![The diamond-cut tumbler lit by the wave engine: diffraction fringes ring its shadow](assets/waves.jpg)](https://absolutdiabolique.github.io/lightjs/demo/)

With `transport: 'waves'`, step 1 above is replaced by a wave simulation. Nothing is traced: the key light is a wave field, and the floor's caustic map is its intensity where it meets the floor.

1. **Layers across the light.** The field lives on planes perpendicular to the light, covering the glass's outline as the light sees it. It starts as 1 (the bare light) and is stepped through the scene one thin layer at a time (split-step Fourier beam propagation).
2. **Air and glass at once.** Each layer takes one forward 2D FFT and two exact angular-spectrum propagators, one for air and one for glass, with no small-angle approximation. Each point of the field then keeps the result for the medium the light actually crossed there, read from the baked distance field. The two results differ by many radians per layer, so near a surface both are first shifted to the phase of the glass fraction crossed before they are blended; blending them directly would cancel the light.
3. **Floor sweep.** The floor is tilted to the planes, so it is read as they sweep through it: every floor point takes its brightness from the two planes on either side of it, interpolated by depth. After the last glass the wave is in free space, and further planes are computed directly from one spectrum.
4. **Surface losses.** Where the light enters or leaves glass, the Fresnel loss follows the angle it meets the surface at. That direction is read from how the wave's phase changes between neighbouring points, not from a traced ray. Light past the critical angle is stopped instead of leaking out at a grazing angle.
5. **Colour and coherence.** Each propagation carries two wavelengths half the spectrum apart (one texel holds both), through a different point of the light's disc. Over passes this sweeps the spectrum, and the light's size washes out fringes the way partial coherence does in real light.
6. **16-bit fields.** The FFT passes are limited by memory traffic, so the field is kept in 16-bit floats (`waveHalf`), which halves it. Each pass rounds the field, and a propagation rounds it about a thousand times in a row. Some GPUs, Apple's included, truncate toward zero when they write 16-bit floats, which on its own darkened the floor by 14%. So each write uses stochastic rounding: a random offset of up to one 16-bit step, chosen for how this GPU rounds (tested once at startup), makes the rounding unbiased. The averaged map then matches 32-bit to 0.1–0.3%, well under the 3–11% difference between two converged 32-bit maps with different light jitter. A GPU whose rounding can't be identified keeps 32-bit fields.

Refraction, focusing, dispersion, interference and diffraction all come out of the wave equation; none is modelled separately.

The building blocks are known numerical optics: split-step beam propagation is standard in fibre optics and electron microscopy, and blending per-medium propagators ("phase shift plus interpolation") comes from seismic imaging. What is specific to lightjs is the combination for real-time caustics: light-aligned layers swept across the floor, the phase-matched blend that copes with glass-to-air contrast, both FFT axes plus the propagators and blend folded into log2(N) fragment passes per transform, and unbiased 16-bit storage through stochastic rounding.

- **Magnified wavelength.** Real light is far too short for the grid, so the wavelength is scaled up, by default to 2.5 grid cells at 555 nm (`waveScale` multiplies it; the demo's **Wavelength** slider). That is why diffraction shows at scene scale. The scale is the smallest that still holds light bent by up to about 60°.
- **Colour.** Magnifying the wavelength also magnifies how differently each colour diffracts and interferes. Fringes that real light keeps far too fine to see would become visible bands of red, green and blue. So by default every colour diffracts at the 555 nm scale (`waveChroma: 1` uses the physical wavelengths). Light through glass still picks up a slightly different phase at each colour, which tints the fringes, so the map's colour, but not its brightness, is averaged over about three wavelengths (`waveColorBlur`). Fringes stay sharp and white, and the colour left is dispersion's smooth rainbows.
- **Cost.** A propagation takes a thousand or more GPU passes. The frame budget spreads them over frames, so the first wave image appears within about a second and the map refines over the next several (`wavePasses` propagations, 48 by default). With 16-bit fields a propagation takes 1.65–1.86× less GPU time, and the frame budget fits as many more passes into each frame, so the map converges about 1.7× sooner at the same frame rate:

  | Scene | Layers + free planes | One propagation, 32-bit → 16-bit |
  | --- | --- | --- |
  | Diamond-cut tumbler | 56 + 19 | 75 → 45 ms |
  | Prism | 64 + 32 | 90 → 54 ms |
  | Glass still life | 107 + 25 | 154 → 83 ms |
  | Drops | 160 + 31 | 206 → 117 ms |

  These are GPU times at 512², all passes back to back. With the frame budget on, 16-bit frames are about 10% cheaper while doing 1.67× the wave work, and the drops' map converged in 26 s instead of about 45 s. Wider FFT radices (4 or 8 per pass, fewer passes) were slower here: each pass reads more, and memory traffic is the limit.
- **Accuracy.** Light crossing surfaces that face the light is handled well. Light grazing walls parallel to it is bent less than it should be. Light reflected inside the glass (total internal reflection) is lost rather than guided, so the wave engine shows less of the bright light piping along thick glass than photon tracing does.

## Performance

The renderer is built to sustain 100 fps at full HD on an Apple M-series Mac, with all of the above turned on.

- **Baked distance field.** The scene's signed distance field is baked into a 3D texture once per scene change. Rays take large steps through the texture and switch to the exact field only near surfaces.
- **Tight ray clipping.** Every primitive has its own bounding box. Rays that miss them all skip glass entirely, and far primitives are skipped when evaluating the field.
- **One field evaluation per loop.** Both tracers are written as a small state machine (march, normal, bounce), so the shader has a single call site for the field. That keeps it compact and coherent on the GPU, about 2× faster than separate loops.
- **Which primitives matter where.** Next to the distance field, a coarse 3D mask records, for each brick of 4×4×4 voxels, the primitives that could be nearest anywhere in it. The exact field then evaluates only those, usually one of the 16, and its loop visits only the mask's set bits. This made both tracers about 2× faster on the 16-piece scenes, and the bake about 3×.
- **Load balancing.** The GPU hands out work by screen area. Glass is slow to trace and background is fast, so when one sits next to the other, a few cores do most of the work while the rest wait. Both tracers therefore keep each 8×8 block of neighbouring pixels (or photons) together, so paths that run side by side stay alike, but scatter the blocks over the image with a fixed shuffle. With 1/9 of the pixels traced per frame, a sample now costs about 35 ms instead of 57 ms on the gallery.
- **Lean caustic mesh.** Each vertex of the photon mesh reads its whole triangle, so a triangle that would add nothing is dropped before it reaches the rasteriser. Dropped triangles: those whose corners took different paths through the glass, and those spread over more than 4096 times their area. Rays leaving glass near grazing had drawn such triangles across the whole map, about 120 layers deep. Tiles of the grid where no photon touched glass aren't drawn at all, since their light lands where it started; one fullscreen pass fills them in. Drawing a pass now takes about 3 ms instead of 21 ms. This also fixed a precision bug: on huge triangles the old per-pixel test for mixed paths failed, and they added stray light. Against a count of the photons' own landing points, the light in the tumbler's shadow was 18% too bright and is now 9%.
- **Pipelined caustics.** Each frame traces a slice of one photon pass and draws the same share of the previous pass's mesh, so no frame carries a whole pass.
- **Frame budget.** `targetFps` (default 100) sets a budget, and the measured frame times pick a quality level. The level reacts to the slowest frames, not just the average:
  - the camera pass traces one pixel per 2×2 up to 5×5 block per frame. The first round is interleaved pixels, with an upsampled preview. Once every pixel has a sample, it traces whole 8×8 tiles instead;
  - the photon pass is spread over up to 8 frames, in steps of 1, 2, 3, 4, 6 and 8 frames, so a level fits the budget closely.

  Still images converge to the same full-resolution result.

Measured on a Mac mini (Apple M6) at 1920×1080, uncapped, before the mask, load balancing and lean mesh above (frames now do the same work in less time):

| Scene | Still | Orbiting | Slowest 5% of frames |
| --- | --- | --- | --- |
| Drops | 145 fps | 148 fps | under 9.8 ms |
| Orbs | 120 fps | 159 fps | under 10.5 ms |
| Prism | 244 fps | 223 fps | under 5.8 ms |
| Rippled glass | 162 fps | 168 fps | under 8.0 ms |
| Ring | 156 fps | 138 fps | under 8.6 ms |
| Diamond-cut tumbler | 164 fps | 157 fps | under 9.4 ms |

With motion turned on, drops run at 136 fps and rippled glass at 128 fps.

With the wave engine (`transport: 'waves'`), same machine and resolution:

| Scene | Still | Orbiting | Light animated |
| --- | --- | --- | --- |
| Drops | 124 fps | 139 fps | 123 fps |
| Orbs | 133 fps | 140 fps | 128 fps |
| Prism | 128 fps | 133 fps | 110 fps |
| Rippled glass | 116 fps | 168 fps | 127 fps |
| Ring | 159 fps | 139 fps | 125 fps |
| Diamond-cut tumbler | 137 fps | 141 fps | 125 fps |

These are while the wave map is still refining; once it has converged the light work stops. They were measured with 32-bit fields; 16-bit fields (now the default) spend about 10% less GPU time per frame and converge the map about 1.7× sooner.

### Detail levels

The fps tables above are at `detail: 'standard'`. The demo starts at Ultra with a 60 fps budget: it trades frame rate for a sharper caustic map, more photons and deeper paths, so a still image takes longer to converge. Time to a converged image at 60 fps (headless Chrome on Apple M6, 60 Hz, 756×469), before and after the optimisations above:

| Scene and detail | Caustics converged | 256 samples/px | 512 samples/px |
| --- | --- | --- | --- |
| Gallery, Standard (360 passes) | 37 → 12 s | 45 → 15 s | 26 s |
| Gallery, High (600 passes) | 81 → 20 s | 77 → 16 s | 32 s |
| Gallery, Ultra (800 passes) | 109 → 40 s | 64 → 17 s | 34 s |
| Jewels, Ultra (800 passes) | 61 → 27 s | 36 → 16 s | 32 s |

Converged images match the earlier renderer to within its own noise. They are 0.3–4% darker, from the stray light removed from the caustic mesh.

The image is readable within a few seconds at every level; the rest is refinement.

### Noise at equal samples

Error against a 1,400-sample reference, 512×384, photon engine, mean of 8 runs. Colour error is the RMS of each channel's difference from brightness; both errors are relative to the mean brightness.

| Scene | Samples/px | Brightness error, before → now | Colour error, before → now → with `denoise: 'color'` |
| --- | --- | --- | --- |
| Prism | 4 | 0.60 → 0.39 | 0.94 → 0.62 → 0.13 |
| Prism | 16 | 0.30 → 0.19 | 0.46 → 0.30 → 0.08 |
| Diamond-cut tumbler | 4 | 0.40 → 0.34 | 0.74 → 0.66 → 0.31 |
| Diamond-cut tumbler | 16 | 0.19 → 0.18 | 0.35 → 0.33 → 0.20 |
| Glass still life | 4 | 0.65 → 0.65 | 1.16 → 1.11 → 0.62 |
| Glass still life | 16 | 0.32 → 0.33 | 0.55 → 0.52 → 0.32 |

"Before" is the previous release (uniform wavelengths, GGX-only coat sampling). On the prism, the new sampling halves the samples needed for the same brightness noise. With colour noise reduction, 16 samples have the colour noise the previous release would need about 500 samples for (extrapolated at 1/√samples). The tracer runs at the same speed. Noise reduction takes about a fifth of a frame while it is active, and the frame budget accounts for it.

A browser draws at most once per display refresh, so on a 60 Hz screen the demo shows 60 fps. To see the real frame rate, tick **Uncapped frame rate (benchmark)** in the demo, which renders back to back.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `lightSize` | `2` | Angular diameter of the key light, degrees. `0` is a point light with hard shadows. |
| `floorGloss` | `0.5` | Strength of the floor's clear coat: `0` matte, `1` a full dielectric coat. |
| `floorRoughness` | `0.5` | Roughness of the coat. |
| `detail` | — | Sets several of the options below at once: `'standard'` (1024² caustic map, 448² photons per pass, 8M voxels, 360 passes, 12 bounces), `'high'` (2048², 640², 16M, 600, 16) or `'ultra'` (2048², 768², 32M, 800, 24). The demo starts at Ultra. |
| `maxBounces` | `12` | Glass surfaces a camera path may meet. Gems need more for their internal reflections. |
| `causticResolution` | `1024` | Side of the caustic map. Changing it at run time rebuilds the map. |
| `causticPasses` | `360` | Photon passes before the caustics count as converged. |
| `ambient` | `1` | Brightness of the room (the dark studio and its two soft boxes). |
| `topLight` | `0` | A large overhead diffuser, as in jewellery photography. It shows in reflections and refractions and lights the floor softly. |
| `indirect` | `true` | Trace the floor's second path (room light through the glass, glossy reflections). |
| `glassTint` | `0.12` | Extra absorption toward red and violet, per unit of glass. |
| `targetFps` | `100` | Frame budget. `0` renders full quality every frame. |
| `uncapped` | `false` | Render back to back instead of once per display refresh (benchmarking). |
| `traceDivisor` | `'auto'` | Or `1`–`5`: trace one pixel per n×n block per frame. |
| `photonSlices` | `'auto'` | Or `1`–`8`: frames one photon pass is spread over. |
| `sdfVoxels` | `8e6` | Voxel budget of the baked distance field. |
| `renderScale` | `1` | Internal resolution relative to the canvas. |
| `denoise` | `'color'` | Noise reduction while the image converges: `'color'` smooths rainbow noise and keeps brightness, `'full'` smooths brightness too, `'off'`. |
| `photonGrid` | `448` | Photon rays per side of the light grid. |
| `maxSpread` | `4096` | Photon triangles spread over more than this many times their area are dropped (about 0.01% of the light; they cost the most to draw). |
| `transport` | `'photons'` | How the key light reaches the floor: `'photons'` (ray traced) or `'waves'` (wave optics, no rays). |
| `waveGrid` | `512` | Waves: field resolution per side (a power of two). `1024` is sharper and about 4× slower. |
| `waveHalf` | `true` | Waves: keep the field in 16-bit floats with stochastic rounding, about 1.7× faster. Falls back to 32-bit where the GPU's rounding can't be identified. |
| `waveScale` | `1` | Waves: wavelength as a multiple of 2.5 grid cells at 555 nm. More means more diffraction. |
| `wavelength` | `null` | Waves: or an explicit wavelength at 555 nm, in scene units. |
| `waveColorBlur` | `3` | Waves: averages the caustics' colour, but not their brightness, over this many wavelengths; `0` turns it off. |
| `waveChroma` | `0` | Waves: `0` diffracts every colour alike (white fringes, colour from dispersion); `1` uses physical wavelengths (coloured fringes). |
| `waveLayer` | `0.08` | Waves: thickness of the propagation layers. |
| `wavePasses` | `48` | Waves: propagations (two wavelengths each) before the map counts as converged. |
| `waveBudget` | `'auto'` | Waves: GPU passes per frame, or `'auto'` to follow the frame budget. |

`stats.fps`, `stats.divisor` and `stats.slices` report the frame rate and the current quality level; `stats.width` and `stats.height` give the render resolution (the canvas's size in CSS pixels times `renderScale`).

## Running locally

Serve the folder and open the demo:

```bash
python3 -m http.server 8173
```

Then open `http://localhost:8173/demo/`. `npm test` checks the glass catalogue (n_d, Abbe numbers), the colour matching functions and the wave engine's frame and FFT indexing.

## Limits

- Up to four glass materials per scene, one key light, and a single floor plane that receives caustics.
- The wave engine bends light by the scene's main glass everywhere. It does apply each primitive's colour, but not a primitive's own `glass`.
- Glass doesn't receive caustics from other glass, and light the glass sends upward is lost.
- `dispersionScale` can exaggerate dispersion for visibility. The demo labels it whenever it isn't at the real value.
- WebGL2 with `EXT_color_buffer_float` is required, which every current desktop browser supports.
- The wave engine's wavelength is magnified (see [Wave optics](#wave-optics-no-rays)), and the camera pass still traces rays to draw the glass itself: only the light reaching the floor is computed as a wave.

## Layout

```
src/
  index.js              public API
  caustics/
    CausticRenderer.js  renderer
    glsl.js             its GLSL
    waves.js            wave-optics light engine (FFT beam propagation)
    primitives.js       glass shapes
  materials.js color.js gl.js
demo/   index.html (the demo) · caustics.js
test/   materials.test.js · waves.test.js · gems.test.js (node --test)
assets/ preview images for this README
```
