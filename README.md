# lightjs

Physically based light simulation in the browser, on the GPU (WebGL2, no build step, no dependencies).

## ▶ Live demos

| [**3D spectral caustics →**](https://absolutdiabolique.github.io/lightjs/demo/caustics.html) | [**2D diffraction through glass →**](https://absolutdiabolique.github.io/lightjs/demo/) |
| --- | --- |
| [![Glass drops casting rainbow caustics](assets/caustics.jpg)](https://absolutdiabolique.github.io/lightjs/demo/caustics.html) | [![White light split by a glass phase grating](assets/wave2d.jpg)](https://absolutdiabolique.github.io/lightjs/demo/) |
| Glass drops, orbs, a prism, rippled glass and a glass ring, path-traced with spectral caustics. Drag to orbit. | White light through a glass grating, lens, prism, double slit, rod and waveguide, solved as full waves. Drag the glass. |

Also live: the [physics validation page](https://absolutdiabolique.github.io/lightjs/test/verify.html), which checks the 2D solver against analytic optics. All pages need a browser with WebGL2 (any current desktop browser).

## Two engines

The library has two engines, one for each scale where light behaves differently:

| Engine | Scale | Physics | Shows |
| --- | --- | --- | --- |
| `LightSim` (2D) | micrometres: features near the wavelength | Full-wave Maxwell solver | Diffraction, interference, refraction, Fresnel reflection, total internal reflection, dispersion |
| `CausticRenderer` (3D) | centimetres: glass objects you can hold | Spectral photon tracing + path tracing | Caustics, dispersion (rainbow fringes), refraction, Fresnel, total internal reflection, depth of field |

Diffraction is invisible at centimetre scale and geometric optics fails at micrometre scale. So the library doesn't force one method onto both: each engine is exact where it is used.

## Running locally

Serve the folder and open the demos:

```bash
python3 -m http.server 8173
```

- `http://localhost:8173/demo/`: 2D wave optics. White light through a glass phase grating, lens, prism, double slit with glass plate, glass rod and waveguide. Drag the glass, rotate it with the scroll wheel, and read the spectrum on the "screen" line.
- `http://localhost:8173/demo/caustics.html`: 3D spectral caustics. Glass drops, orbs, a prism, rippled glass (pool light) and a glass ring. Drag to orbit; the image refines over a few seconds.
- `http://localhost:8173/test/verify.html`: physics validation against analytic optics.

## 2D wave optics: `LightSim`

```js
import { LightSim, PlaneWave, lens, BK7, visibleSpectrum } from './src/index.js';

const sim = new LightSim(canvas, {
  width: 28, height: 15.75,          // µm
  resolution: 40,                    // cells per µm
  wavelengths: visibleSpectrum(8),   // nm; 1 to 12 channels
});
sim.add(lens(BK7, { x: 8, y: 7.9, diameter: 11, r1: 12, r2: 12 }));
sim.add(new PlaneWave({ x: 2.2, y: 7.9, width: 10.5 }));
sim.start();

const profile = sim.probe(20, 0, 20, 15.75, 256);   // time-averaged intensity along a line
```

How it works:
- **Equation.** In 2D with TM (E_z) polarisation, Maxwell's equations reduce exactly to the scalar wave equation ∇²E = (n/c)² ∂²E/∂t². It is solved with leapfrog time stepping and a 4th-order Laplacian.
- **Wavelengths.** Four wavelengths run in each RGBA texel, each with its own refractive index from real Sellmeier data. That gives dispersion for free.
- **Numerical dispersion correction.** The update coefficient is chosen per wavelength and per cell so the discrete scheme has the exact physical phase velocity. Without this, the grid itself would add fake colour fringes.
- **Boundaries.** A perfectly matched layer (Grote–Sim formulation for the second-order wave equation) absorbs outgoing light at any angle.
- **Sources.** Huygens source pairs radiate in one direction only. They are injected as time derivatives, so no DC drift builds up.
- **Intensity.** Ripple-free intensity per channel comes from the quadrature estimate u² + (u̇/ω)².
- **Display.** Channels are combined through the CIE 1931 colour matching functions, white-balanced so a flat spectrum looks white.
- **Geometry.** Shapes are signed distance fields rasterised with area coverage, giving anti-aliased interfaces with no staircasing.

Building blocks:
- Shapes: `Circle`, `Rect`, `Polygon`, `Group`, plus `lens()`, `prism()`, `grating()` and `slits()`.
- Sources: `PlaneWave`, `GaussianBeam`, `PointSource`, each continuous or pulsed.
- Materials: `BK7`, `FusedSilica`, `SF11`, `Water`, `Diamond`, `Metal` (perfect conductor), `Absorber`, or `dielectric(n)`.

### Validation (`test/verify.html`)

| Check | Measured | Theory |
| --- | --- | --- |
| Grating first order, 500 nm | 19.08° | 19.47° |
| Grating first order, 650 nm | 25.62° | 25.68° |
| Snell refraction, 30° into BK7 | 19.52° | 19.22° |
| Fresnel amplitude reflection, normal incidence | 0.201 | 0.206 |
| Boundary (PML) amplitude reflection | 0.0004 | 0 |

`npm test` checks the glass catalogue (n_d, Abbe numbers) and the colour white balance.

## 3D caustics: `CausticRenderer`

```js
import { CausticRenderer, Drop, Sphere, SF11 } from './src/index.js';

const r = new CausticRenderer(canvas, { glass: SF11, dispersionScale: 3, lightElevation: 30 });
r.add(new Sphere({ center: [0, 0.8, 0], radius: 0.8 }));
r.add(new Drop({ top: [1, 5, -2], tip: [0.5, 0.05, 0], r1: 0.9, r2: 0.06, bend: [-0.5, 0, 0.4], wobble: 0.05 }));
r.start();
```

How it works:
1. **Photon pass.** A grid of rays from a directional light is traced through the glass. Each ray handles refraction, Fresnel loss and up to dozens of total internal reflections, at one wavelength per frame swept across the spectrum.
   - The grid is rasterised onto the floor as a mesh, with intensity = source area / landed area. This gives sharp caustics without photon noise.
   - Triangles whose corners took different paths are dropped, so silhouettes stay clean.
2. **Camera pass.** A spectral path tracer picks one wavelength per sample, so the glass disperses every colour differently. It adds thin-lens depth of field, and lights the floor from the caustic map.
3. **Post.** Bloom, lens chromatic aberration, ACES tone mapping, vignette and film grain.

Both passes accumulate progressively. Caustics don't depend on the camera, so orbiting keeps them; only the camera image restarts.

Primitives: `Sphere`, `RoundBox`, `Drop` (bent, lumpy rounded cone), `Prism`, `Torus`, `RippleSlab` (up to 8, smoothly blended).

## Limits

- **`LightSim` is 2D.** Objects are infinitely long cylinders seen in cross-section, with one polarisation (TM). A 3D full-wave solve costs about 1000× more and is out of reach for real time in a browser.
- **`CausticRenderer` scenes are simple.**
  - One glass material per scene, one directional light, and a single floor plane that receives caustics.
  - Glass doesn't receive caustics from other glass.
  - Light the glass sends upward is lost.
- **Dispersion scale.** The `dispersionScale` option in both engines can exaggerate dispersion for visibility. The demos label it whenever it isn't at the real value.
- **Hardware.** WebGL2 with `EXT_color_buffer_float` is required, which every current desktop browser supports.

## Layout

```
src/
  index.js            public API
  LightSim.js         2D wave solver
  shaders.js          its GLSL
  shapes.js sources.js materials.js color.js gl.js
  caustics/
    CausticRenderer.js  3D renderer
    glsl.js             its GLSL
    primitives.js       glass shapes
demo/   index.html (2D) · caustics.html (3D)
test/   verify.html (physics checks, in a browser) · materials.test.js (node --test)
assets/ preview images for this README
```
