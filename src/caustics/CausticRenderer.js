import { createContext, Program, createTexture, createFramebuffer } from '../gl.js';
import { cieXYZ, xyzToLinearSRGB } from '../color.js';
import { BK7 } from '../materials.js';
import {
  MAX_PRIMS, MAX_GLASSES, PHOTON_TILE, photonTraceFS, photonVS, photonFS, photonTilesFS, photonBaseFS, fullscreenVS, accumulateFS, chromaBlurFS, denoiseFS, denoiseDownFS, denoiseUpFS, renderFS, resolveFS, bakeFS, bakeMaskFS,
  brightFS, blurFS, compositeFS,
} from './glsl.js';
import { WaveOptics, lightFrame } from './waves.js';

const DEG = Math.PI / 180;
const LAMBDA_MIN = 390, LAMBDA_MAX = 700;
const MAX_DIVISOR = 5;
// Quality levels of the frame budget: [trace divisor, photon slices]. Higher
// levels trace fewer pixels and spread photon passes over more frames.
const LEVELS = [[1, 1], [1, 2], [2, 2], [2, 3], [2, 4], [3, 4], [3, 6], [4, 6], [4, 8], [5, 8]];

/** Clamped linear-sRGB response of a wavelength (matches spectrumRGB in GLSL). */
function spectrumRGB(nm) {
  return xyzToLinearSRGB(cieXYZ(nm)).map((v) => Math.max(v, 0));
}

/** Per-channel mean response over the sampled band: dividing by it makes a flat spectrum white. */
function spectrumNorm() {
  const n = 621, acc = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const c = spectrumRGB(LAMBDA_MIN + ((LAMBDA_MAX - LAMBDA_MIN) * i) / (n - 1));
    for (let k = 0; k < 3; k++) acc[k] += c[k] / n;
  }
  return acc;
}

/**
 * Inverse CDF (65 nodes, piecewise linear) of the wavelength density: the sum of the
 * R, G and B responses (each over its mean), with 2% of a uniform density so every
 * wavelength stays possible. Sampling it is one-sample MIS over the three channels.
 */
function lambdaTable(norm) {
  const n = 3101, M = 64, span = LAMBDA_MAX - LAMBDA_MIN;
  const cdf = new Float64Array(n);
  let acc = 0, prev = 0;
  for (let i = 0; i < n; i++) {
    const l = LAMBDA_MIN + (span * i) / (n - 1);
    const p = spectrumRGB(l).reduce((a, v, k) => a + v / norm[k], 0) + 0.06;
    if (i > 0) acc += 0.5 * (p + prev);
    cdf[i] = acc;
    prev = p;
  }
  const tab = new Float32Array(M + 1);
  tab[0] = LAMBDA_MIN; tab[M] = LAMBDA_MAX;
  for (let j = 1, i = 1; j < M; j++) {
    const target = (acc * j) / M;
    while (cdf[i] < target) i++;
    const f = (target - cdf[i - 1]) / (cdf[i] - cdf[i - 1]);
    tab[j] = LAMBDA_MIN + (span * (i - 1 + f)) / (n - 1);
  }
  return tab;
}

/** A wavelength for u in [0, 1) from the table, and its colour weight (mean 1 per channel). */
function sampleLambda(tab, norm, u) {
  const M = tab.length - 1, s = u * M, i = Math.min(Math.floor(s), M - 1);
  const nm = tab[i] + (tab[i + 1] - tab[i]) * (s - i);
  const pdf = 1 / (M * (tab[i + 1] - tab[i]));
  return { nm, rgb: spectrumRGB(nm).map((v, k) => v / (norm[k] * (LAMBDA_MAX - LAMBDA_MIN) * pdf)) };
}

/**
 * Detail levels: caustic map resolution, photons per pass (grid side), distance-field
 * voxels, photon passes until converged and glass surfaces per camera path.
 */
export const DETAIL = {
  standard: { causticResolution: 1024, photonGrid: 448, sdfVoxels: 8e6, causticPasses: 360, maxBounces: 12 },
  high: { causticResolution: 2048, photonGrid: 640, sdfVoxels: 16e6, causticPasses: 600, maxBounces: 16 },
  ultra: { causticResolution: 2048, photonGrid: 768, sdfVoxels: 32e6, causticPasses: 800, maxBounces: 24 },
};

const smooth = (e0, e1, x) => { const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1); return t * t * (3 - 2 * t); };

/** The room's radiance without the key light (matches envRadiance in GLSL with uAmbient = 1). */
function roomRadiance(d) {
  const az = Math.atan2(d[0], -d[2]);
  const box1 = smooth(0.16, 0.10, Math.abs(az - 0.9)) * smooth(-0.05, 0.25, d[1]) * smooth(0.95, 0.7, d[1]);
  const box2 = smooth(0.10, 0.06, Math.abs(az + 1.3)) * smooth(0.0, 0.3, d[1]) * smooth(0.9, 0.6, d[1]);
  return 0.002 + 1.4 * box1 + 0.7 * box2;
}

/** The overhead diffuser (matches the uTopLight term of envRadiance, at strength 1). */
const topRadiance = (d) => smooth(0.8, 0.9, d[1]);

/** Cosine-weighted mean of a sky radiance over the upper hemisphere (what a matte floor sees). */
const irrCache = new Map();
function roomIrradiance(radiance = roomRadiance) {
  if (irrCache.has(radiance)) return irrCache.get(radiance);
  const n = 256;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      // cosine-weighted stratified directions: the mean of the samples is the answer
      const u1 = (i + 0.5) / n, u2 = (j + 0.5) / n;
      const r = Math.sqrt(u1), a = 2 * Math.PI * u2;
      sum += radiance([r * Math.cos(a), Math.sqrt(1 - u1), r * Math.sin(a)]);
    }
  }
  const v = sum / (n * n);
  irrCache.set(radiance, [v, v, v]);
  return irrCache.get(radiance);
}

const sub = (a, b) => a.map((v, i) => v - b[i]);
const norm = (a) => { const l = Math.hypot(...a); return a.map((v) => v / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

const gcd = (a, b) => (b ? gcd(b, a % b) : a);
/** A multiplier coprime with n near the golden section of n, and its inverse modulo n (a shuffle of 0..n-1). */
function shuffle(n) {
  if (n <= 2) return [1, 1];
  let p = Math.max(1, Math.round(n * 0.6180339887));
  while (gcd(p, n) !== 1) p++;
  // inverse by the extended Euclidean algorithm
  let [r0, r1, t0, t1] = [n, p % n, 0, 1];
  while (r1) { const q = Math.floor(r0 / r1); [r0, r1] = [r1, r0 - q * r1]; [t0, t1] = [t1, t0 - q * t1]; }
  return [p % n, ((t0 % n) + n) % n];
}

/** Visit order of the pixels of a d x d block: spreads consecutive frames apart. */
function blockOrder(d) {
  const cells = [];
  for (let y = 0; y < d; y++) for (let x = 0; x < d; x++) cells.push([x, y]);
  // bit-reversal-like scramble: alternate far-apart cells
  return cells.map((c, i) => ({ c, k: ((i * 0.6180339887) % 1) })).sort((a, b) => a.k - b.k).map((e) => e.c);
}

/**
 * Real-time spectral caustics in 3D.
 *
 * Light transport is split in two GPU passes that both converge progressively:
 *  1. Photon pass: a grid of rays from the key light is traced through the
 *     glass (refraction, Fresnel loss, total internal reflection, spectral
 *     absorption), one wavelength and one point of the light's disc per pass,
 *     so passes add up to soft shadows. The grid is rasterised as a mesh onto
 *     the floor with intensity = source area / landed area, so caustics come
 *     out sharp instead of speckled. Passes are pipelined: each frame traces a
 *     slice of one pass and splats the same share of the previous one.
 *     With transport: 'waves' this pass is replaced by wave optics (waves.js):
 *     the light is propagated as a wave by FFT beam propagation, no rays.
 *  2. Camera pass: a spectral path tracer (one wavelength per sample, walking
 *     the spectrum by the golden ratio) renders the glass with depth of field.
 *     The floor is a matte base under a rough clear coat: lit by the caustic
 *     map, with the key light's coat highlight evaluated directly, and one
 *     further path for the room's light and glossy reflections of the glass.
 * Then bloom, lens chromatic aberration, ACES tone mapping, vignette and grain.
 *
 * Both tracers march a distance field baked into a 3D texture, refining with
 * the exact field near surfaces. A frame budget (`targetFps`) keeps frames
 * short: the measured frame interval drives a quality level, and when a full
 * frame does not fit, the camera pass traces one pixel per 2x2 (up to 5x5)
 * block per frame and the photon pass is spread over several frames. Still
 * images converge to the same full-resolution result.
 */
export class CausticRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    const { gl, floatLinear } = createContext(canvas);
    this.gl = gl;
    this.floatLinear = floatLinear;

    Object.assign(this, {
      glass: BK7,
      dispersionScale: 1,
      absorption: 0.03,        // glass absorption, 1/unit, at every wavelength
      glassTint: 0.12,         // extra absorption toward red and violet (faint tint of thick glass)
      smooth: 0.15,
      lightElevation: 28,
      lightAzimuth: 0,
      lightIntensity: 2.2,
      lightColor: [1, 1, 1],
      lightSize: 2,            // angular diameter of the key light, degrees (soft shadows)
      ambient: 1,              // room light: the dark studio and its two soft boxes
      topLight: 0,             // a large overhead diffuser (seen in reflections; lights the floor softly)
      indirect: true,          // second path from the floor: room light through the glass, glossy reflections
      floorGloss: 0.5,         // floor clear coat: 0 matte, 1 full dielectric coat (n = 1.5)
      floorRoughness: 0.5,
      spot: [0, 1.5, 6],
      region: [-8, -6, 16, 16],
      causticResolution: 1024,
      photonGrid: 448,
      maxSpread: 4096,         // photon triangles spread over more than this times their area are dropped (~0.01% of the light)
      causticPasses: 360,
      renderScale: 1,
      maxSamples: 4096,
      maxBounces: 12,          // glass surfaces a camera path may meet (gems need more)
      denoise: 'color',        // noise reduction while the image converges: 'color', 'full' or 'off'
      sdfVoxels: 8e6,
      targetFps: 100,          // frame budget; 0 renders full quality every frame
      uncapped: false,         // render back-to-back instead of once per display refresh (benchmarking)
      traceDivisor: 'auto',    // or 1..5: trace one pixel per n x n block per frame
      photonSlices: 'auto',    // or 1..8: frames one photon pass is spread over
      transport: 'photons',    // how the key light reaches the floor: 'photons' (ray traced) or 'waves' (wave optics, no rays)
      waveGrid: 512,           // waves: field resolution (power of two)
      waveHalf: true,          // waves: keep the field in 16-bit floats (about 1.8x faster)
      waveScale: 1,            // waves: wavelength, as a multiple of 2.5 grid cells at 555 nm (more = more diffraction)
      wavelength: null,        // waves: or an explicit wavelength at 555 nm, scene units
      waveColorBlur: 3,        // waves: smooth the caustics' colour (not brightness) over this many wavelengths; 0 = off
      waveChroma: 0,           // waves: 0 = every colour diffracts alike (white fringes), 1 = physical wavelengths (coloured fringes)
      waveLayer: 0.08,         // waves: thickness of the propagation layers, scene units
      waveMargin: 0.15,        // waves: margin of the field around the glass's outline, fraction of its size
      wavePasses: 48,          // waves: propagations (two wavelengths each) until converged
      waveBudget: 'auto',      // waves: GPU passes per frame, or 'auto' (follows the frame budget)
      exposure: 1,
      bloom: 0.5,
      chromatic: 1,
      grain: 0.045,
      vignette: 0.55,
      floorTone: 0.55,
      aperture: 0.06,
      focusOffset: 0,
      animated: false,
      camera: { target: [0.3, 1.0, 0], yaw: 0, pitch: 12, distance: 7.5, fov: 40 },
    }, opts);

    this.primitives = [];
    this.samples = 0;          // average samples per pixel since the last reset
    this.causticFrames = 0;    // completed photon passes
    this.running = false;
    this.onBeforeFrame = null;
    this.onFrame = null;
    this.stats = { fps: 0, divisor: 1, slices: 1, level: 0, width: 0, height: 0 };
    this._cwNorm = spectrumNorm();
    this._lamTab = lambdaTable(this._cwNorm);
    this._sceneSig = '';
    this._geomSig = '';
    this._geomChanges = 0;
    this._viewSig = '';
    this._cur = 0;
    this._ccur = 0;
    this._frameNo = 0;
    this._viewFrames = 0;      // camera frames since the last reset
    this._divisor = 1;
    this._blockStep = 0;
    this._slices = 1;
    this._slice = 0;
    this._pass = null;
    this._level = 0;           // frame-budget quality level (index into LEVELS)
    this._dts = [];            // recent frame intervals, ms
    this._hold = 0;            // frames to wait before the next level change
    this._sinceChange = 0;
    this._probeWait = 90;      // frames between attempts at a finer level (capped mode)
    this._probing = false;
    this._skipDts = 0;

    this.programs = {
      photonTrace: new Program(gl, fullscreenVS, photonTraceFS),
      photon: new Program(gl, photonVS, photonFS),
      photonTiles: new Program(gl, fullscreenVS, photonTilesFS),
      photonBase: new Program(gl, fullscreenVS, photonBaseFS),
      accumulate: new Program(gl, fullscreenVS, accumulateFS),
      chromaBlur: new Program(gl, fullscreenVS, chromaBlurFS),
      denoise: new Program(gl, fullscreenVS, denoiseFS),
      denoiseDown: new Program(gl, fullscreenVS, denoiseDownFS),
      denoiseUp: new Program(gl, fullscreenVS, denoiseUpFS),
      render: new Program(gl, fullscreenVS, renderFS),
      resolve: new Program(gl, fullscreenVS, resolveFS),
      bake: new Program(gl, fullscreenVS, bakeFS),
      bakeMask: new Program(gl, fullscreenVS, bakeMaskFS),
      bright: new Program(gl, fullscreenVS, brightFS),
      blur: new Program(gl, fullscreenVS, blurFS),
      composite: new Program(gl, fullscreenVS, compositeFS),
    };
    this.emptyVao = gl.createVertexArray();
    this._buildMesh();
    this._buildCausticTargets();
    this._resize();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(canvas);
    }
  }

  add(...prims) {
    for (const p of prims.flat()) {
      if (this.primitives.length >= MAX_PRIMS) throw new Error(`lightjs: at most ${MAX_PRIMS} glass primitives`);
      this.primitives.push(p);
    }
    return prims[0];
  }

  clear() { this.primitives = []; }

  /** Set several quality settings at once: 'standard', 'high' or 'ultra' (see DETAIL). */
  set detail(level) {
    const d = DETAIL[level];
    if (!d) throw new Error(`lightjs: unknown detail level ${level}`);
    Object.assign(this, d);
    this._detail = level;
  }
  get detail() { return this._detail ?? 'custom'; }

  /** Direction the light travels (unit vector, pointing down). */
  get lightDir() {
    const e = this.lightElevation * DEG, a = this.lightAzimuth * DEG;
    return [Math.sin(a) * Math.cos(e), -Math.sin(e), Math.cos(a) * Math.cos(e)];
  }

  /** Absorption coefficient of the glass at a wavelength (matches absorbAt in GLSL). */
  absorptionAt(nm) {
    return this.absorption + this.glassTint * (smooth(560, 720, nm) + 0.5 * smooth(470, 390, nm));
  }

  /**
   * Direction of light from point k of the key light's disc. Passes walk the disc
   * with a low-discrepancy sequence, so accumulated passes give soft shadows.
   */
  _lightDirSample(k) {
    const d = this.lightDir;
    const radius = (this.lightSize / 2) * DEG;
    if (radius <= 0) return d;
    const r = radius * Math.sqrt((0.5 + k * 0.7548776662) % 1);
    const a = 2 * Math.PI * ((0.5 + k * 0.5698402910) % 1);
    const u = norm(cross(Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], d));
    const v = cross(d, u);
    const t = Math.tan(r);
    return norm(d.map((x, i) => x + t * (Math.cos(a) * u[i] + Math.sin(a) * v[i])));
  }

  /** Refractive index used for a wavelength (after dispersionScale), of the renderer's glass or another. */
  effectiveIndex(nm, glass = this.glass) {
    const nd = glass.index(587.6);
    return nd + this.dispersionScale * (glass.index(nm) - nd);
  }

  /** The glasses in use: the renderer's first, then those primitives ask for (at most MAX_GLASSES). */
  _glassSlots() {
    const slots = [this.glass];
    for (const p of this.primitives) {
      if (p.glass && !slots.includes(p.glass)) slots.push(p.glass);
    }
    if (slots.length > MAX_GLASSES) throw new Error(`lightjs: at most ${MAX_GLASSES} different glasses in a scene`);
    return slots;
  }

  cameraBasis() {
    const c = this.camera;
    const yaw = c.yaw * DEG, pitch = c.pitch * DEG;
    const pos = [
      c.target[0] + c.distance * Math.sin(yaw) * Math.cos(pitch),
      c.target[1] + c.distance * Math.sin(pitch),
      c.target[2] + c.distance * Math.cos(yaw) * Math.cos(pitch),
    ];
    const fwd = norm(sub(c.target, pos));
    const right = norm(cross(fwd, [0, 1, 0]));
    const up = cross(right, fwd);
    return { pos, fwd, right, up };
  }

  start() {
    if (this.running) return;
    this.running = true;
    const gl = this.gl;
    const fences = [];
    let last = performance.now(), prev = last, frames = 0;
    const channel = new MessageChannel();
    const tick = () => {
      if (!this.running) return;
      if (this.uncapped) {
        // keep at most two frames in flight so the count reflects frames the GPU finished
        if (fences.length >= 2) {
          if (gl.clientWaitSync(fences[0], 0, 0) === gl.TIMEOUT_EXPIRED) { channel.port2.postMessage(0); return; }
          gl.deleteSync(fences.shift());
        }
      } else {
        while (fences.length) gl.deleteSync(fences.shift());
      }
      const now = performance.now();
      this._noteFrame(now - prev);
      prev = now;
      if (this.onBeforeFrame) this.onBeforeFrame(now / 1000);
      this.frame(now / 1000);
      if (this.uncapped) { fences.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)); gl.flush(); }
      frames++;
      if (now - last > 500) { this.stats.fps = (frames * 1000) / (now - last); frames = 0; last = now; }
      if (this.onFrame) this.onFrame(this);
      if (this.uncapped && !document.hidden) channel.port2.postMessage(0);
      else this._raf = requestAnimationFrame(tick);
    };
    channel.port1.onmessage = tick;
    this._channel = channel;
    this._raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this._raf);
    if (this._channel) { this._channel.port1.onmessage = null; this._channel = null; }
  }

  destroy() {
    this.stop();
    this._ro?.disconnect();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  /** True once both the caustics and the image have fully converged (frames then only re-run post). */
  get converged() {
    return !this.animated && this.causticFrames >= this._causticTarget() && this.samples >= this.maxSamples;
  }

  /** Render one frame: refine caustics and the image, then post-process. */
  frame(time = performance.now() / 1000) {
    this._resize();
    if (this.photonGrid !== this._builtGrid || this.causticResolution !== this._builtRes) this._rebuildCausticTargets();
    const sceneSig = this._sceneSignature();
    if (sceneSig !== this._sceneSig) {
      this._sceneSig = sceneSig;
      // a static scene restarts its accumulation; an animated one blends changes in
      if (!this.animated) this.reset();
      this._uploadScene();
      // a one-off re-bake makes a slow frame that says nothing about the budget
      // (animated scenes change every frame: that work is part of the budget)
      if (!this.animated) this._skipDts = 3;
    }
    const viewSig = JSON.stringify([this.camera, this.aperture, this.focusOffset, this._rw, this._rh]);
    if (viewSig !== this._viewSig) {
      this._viewSig = viewSig;
      this._resetView();
    }
    const light = this.animated || this.causticFrames < this._causticTarget();
    const camera = this.animated || this.samples < this.maxSamples;
    this._plan();
    if (light) this.transport === 'waves' ? this._waveStep() : this._photonStep();
    if (camera) this._renderPass();
    this._post(time);
    this._frameNo++;
  }

  /** Restart caustic and image accumulation (e.g. after switching scenes while animated). */
  reset() {
    this.causticFrames = 0;
    this._slice = 0;
    this._prevPass = null;
    this._waveGen = null;
    this._causticView = null;
    this._resetView();
    // a new scene may be much cheaper or dearer: restart the budget near the fine end
    // (a heavy scene steps up within a few frames)
    this._level = Math.min(this._level, 1);
    this._probeWait = 90;
    this._probing = false;
    this._dts.length = 0;
    this._skipDts = 3;
  }

  // ------------------------------------------------------------- internals

  _resetView() {
    this.samples = 0;
    this._viewFrames = 0;
    this._covered = false;
    this._blockStep = 0;
  }

  _causticTarget() { return this.transport === 'waves' ? this.wavePasses : this.causticPasses; }

  /** This frame's trace divisor and photon slicing (frame-budget level, or fixed overrides). */
  _plan() {
    const [ld, ls] = this.targetFps > 0 ? LEVELS[this._level] : [1, 1];
    const div = this.traceDivisor === 'auto' ? ld : Math.round(this.traceDivisor);
    const slices = this.photonSlices === 'auto' ? ls : Math.round(this.photonSlices);
    const d = Math.min(MAX_DIVISOR, Math.max(1, div));
    if (d !== this._divisor) { this._divisor = d; this._blockStep = 0; this._order = null; }
    if (this._slice === 0) this._slices = Math.min(8, Math.max(1, slices));
    Object.assign(this.stats, { divisor: this._divisor, slices: this._slices, level: this._level, width: this._rw, height: this._rh });
  }

  /**
   * Frame-budget controller, driven by real frame intervals (timer queries are
   * unreliable on tile-based GPUs). Capped: the target is the display's refresh
   * interval (or 1/targetFps if that is longer); frames that miss it raise the
   * level, and finer levels are re-tried with back-off. Uncapped: the target is
   * 1/targetFps; finer levels are taken when the measured rate clearly leaves
   * room, and re-tried with back-off otherwise.
   */
  _noteFrame(dt) {
    if (this.targetFps <= 0) return;
    if (this._skipDts > 0) { this._skipDts--; return; }
    if (!(dt > 0) || dt > 250) return;                 // tab switches, debugger pauses
    const h = this._dts;
    h.push(dt);
    if (h.length > 120) h.shift();
    if (!this.uncapped && h.length >= 30) {
      const sorted = [...h].sort((a, b) => a - b);
      this._refresh = Math.min(50, Math.max(4, sorted[Math.floor(sorted.length * 0.1)]));
    }
    // uncapped aims 10% above the target rate so it holds the target with margin
    const target = this.uncapped ? 1000 / (this.targetFps * 1.1) : Math.max(this._refresh ?? 1000 / 60, 1000 / this.targetFps);
    this._sinceChange++;
    if (this._hold > 0) { this._hold--; return; }
    const n = Math.min(8, h.length);
    let recent = 0;
    for (let i = h.length - n; i < h.length; i++) recent += h[i] / n;
    const top = LEVELS.length - 1;
    if (recent > target * (this.uncapped ? 1.05 : 1.1) && this._level < top) {
      if (this._probing && this._sinceChange < 60) this._probeWait = Math.min(1800, this._probeWait * 2);
      const steps = Math.max(1, Math.min(3, Math.ceil(Math.log2(recent / target))));
      this._setLevel(Math.min(top, this._level + steps));
      this._probing = false;
      return;
    }
    // sustained, not just on average: if the slowest tenth of the last 30 frames
    // overruns (uncapped: 1/targetFps; capped: missed refreshes), go one level up
    if (h.length >= 30 && this._level < top) {
      const tail = h.slice(-30).sort((a, b) => a - b)[26];
      const limit = this.uncapped ? 1000 / this.targetFps : target * 1.5;
      if (tail > limit) {
        if (this._probing) this._probeWait = Math.min(1800, this._probeWait * 2);
        this._setLevel(this._level + 1);
        this._probing = false;
        return;
      }
    }
    if (this._level === 0) return;
    if (this._probing && this._sinceChange >= 60) { this._probing = false; this._probeWait = 90; }
    // a conservative estimate of the finer level's frame time (as if the whole frame scaled with the
    // work) allows an immediate step; otherwise try it now and then, backing off after failures
    const [d0, s0] = LEVELS[this._level], [d1, s1] = LEVELS[this._level - 1];
    if (this.uncapped && recent * ((d0 * d0) / (d1 * d1)) * (s0 / s1) < target * 0.9) {
      this._setLevel(this._level - 1);
    } else if (this._sinceChange > this._probeWait) {
      this._setLevel(this._level - 1);
      this._probing = true;
    }
  }

  _setLevel(level) {
    this._level = level;
    this._hold = 10;
    this._sinceChange = 0;
    this._dts.length = 0;
  }

  /** The photon mesh is drawn instanced per tile, without buffers (see photonVS). */
  _buildMesh() {
    this.meshVao ??= this.gl.createVertexArray();
    this.meshCount = PHOTON_TILE * PHOTON_TILE * 6;
  }

  /** Caustic map or photon grid resized (e.g. a new detail level): new targets, caustics restart. */
  _rebuildCausticTargets() {
    const gl = this.gl;
    for (const t of [this.causticFrame, ...this.causticAcc, ...this.causticChroma, ...this.photonHits, this.photonTiles]) gl.deleteTexture(t);
    for (const fb of [this.causticFrameFb, ...this.causticAccFb, ...this.causticChromaFb, ...this.photonHitsFb, this.photonTilesFb]) gl.deleteFramebuffer(fb);
    this._buildCausticTargets();
    this.reset();
  }

  _buildCausticTargets() {
    const gl = this.gl;
    const C = this.causticResolution;
    this._builtRes = C;
    this._builtGrid = this.photonGrid;
    this.causticFrame = createTexture(gl, C, C, { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT });
    this.causticFrameFb = createFramebuffer(gl, [this.causticFrame]);
    this.causticAcc = [createTexture(gl, C, C), createTexture(gl, C, C)];
    this.causticAccFb = this.causticAcc.map((t) => createFramebuffer(gl, [t]));
    // wave mode: the map with its colour smoothed (an intermediate and the result)
    this.causticChroma = [createTexture(gl, C, C), createTexture(gl, C, C)];
    this.causticChromaFb = this.causticChroma.map((t) => createFramebuffer(gl, [t]));
    const N = this.photonGrid;
    // two hit buffers: one pass is traced while the previous one is splatted; whole 8 x 8
    // blocks, shuffled (see hitsGLSL)
    const B = Math.ceil(N / 8), [hp, hpi] = shuffle(B);
    this._hitU = { uHitBlocks: [B, B], uHitPerm: [hp, hp], uHitPermInv: [hpi, hpi] };
    this._hitSize = B * 8;
    this.photonHits = [createTexture(gl, B * 8, B * 8), createTexture(gl, B * 8, B * 8)];
    this.photonHitsFb = this.photonHits.map((t) => createFramebuffer(gl, [t]));
    this._tiles = Math.ceil((N - 1) / PHOTON_TILE);
    this.photonTiles = createTexture(gl, this._tiles, this._tiles, { internalFormat: gl.R8, format: gl.RED, type: gl.UNSIGNED_BYTE });
    this.photonTilesFb = createFramebuffer(gl, [this.photonTiles]);
    this._hcur = 0;
  }

  _resize() {
    const c = this.canvas, gl = this.gl;
    const cssW = c.clientWidth || 960, cssH = c.clientHeight || 540;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const rw = Math.max(64, Math.round(cssW * this.renderScale));
    const rh = Math.max(64, Math.round(cssH * this.renderScale));
    if (rw === this._rw && rh === this._rh) return;
    this._rw = rw; this._rh = rh;
    if (this.viewAcc) {
      [...this.viewAcc, ...this.denoiseTex, ...this.denoiseLow, this.sampleTex, this.bloomA, this.bloomB].forEach((t) => gl.deleteTexture(t));
      [...this.viewAccFb, ...this.denoiseFb, ...this.denoiseLowFb, this.sampleFb, this.bloomAFb, this.bloomBFb].forEach((f) => gl.deleteFramebuffer(f));
    }
    this.viewAcc = [createTexture(gl, rw, rh), createTexture(gl, rw, rh)];
    this.viewAccFb = this.viewAcc.map((t) => createFramebuffer(gl, [t]));
    // whole 8 x 8 tiles: tiled tracing fills them all (see _renderPass)
    this.sampleTex = createTexture(gl, Math.ceil(rw / 8) * 8, Math.ceil(rh / 8) * 8, { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT });
    this.denoiseTex = [createTexture(gl, rw, rh, { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT })];
    this.denoiseFb = this.denoiseTex.map((t) => createFramebuffer(gl, [t]));
    this._lw = Math.ceil(rw / 2); this._lh = Math.ceil(rh / 2);
    this.denoiseLow = [0, 1].map(() => createTexture(gl, this._lw, this._lh, { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT }));
    this.denoiseLowFb = this.denoiseLow.map((t) => createFramebuffer(gl, [t]));
    this.sampleFb = createFramebuffer(gl, [this.sampleTex]);
    const bw = Math.max(16, rw >> 2), bh = Math.max(16, rh >> 2);
    this._bw = bw; this._bh = bh;
    const half = { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT, filter: gl.LINEAR };
    this.bloomA = createTexture(gl, bw, bh, half);
    this.bloomB = createTexture(gl, bw, bh, half);
    this.bloomAFb = createFramebuffer(gl, [this.bloomA]);
    this.bloomBFb = createFramebuffer(gl, [this.bloomB]);
    this._resetView();
  }

  _sceneSignature() {
    return JSON.stringify([
      this.primitives.map((p) => [p.encode(), p.sigma, p.glass?.id ?? 0]), this.sdfVoxels, this.glass.id, this.dispersionScale, this.absorption, this.glassTint, this.smooth,
      this.lightElevation, this.lightAzimuth, this.lightIntensity, this.lightColor, this.lightSize, this.spot, this.region,
      this.floorTone, this.floorGloss, this.floorRoughness, this.ambient, this.topLight, this.indirect,
      this.transport, this.waveGrid, this.waveScale, this.wavelength, this.waveChroma, this.waveLayer,
    ]);
  }

  _uploadScene() {
    const enc = this.primitives.map((p) => p.encode());
    const arr = () => new Float32Array(MAX_PRIMS * 4);
    const U = { uPA: arr(), uPB: arr(), uPC: arr(), uPR0: arr(), uPR1: arr(), uPR2: arr(), uPBound: arr(), uPBoxC: arr(), uPBoxE: arr() };
    const pad = this.smooth + 0.03;
    enc.forEach((e, i) => {
      U.uPA.set(e.A, i * 4);
      U.uPB.set(e.B, i * 4);
      U.uPC.set(e.C, i * 4);
      U.uPR0.set([...e.rot[0], e.type], i * 4);
      U.uPR1.set([...e.rot[1], 0], i * 4);
      U.uPR2.set([...e.rot[2], 0], i * 4);
      U.uPBound.set(e.bound, i * 4);
      U.uPBoxC.set([0, 1, 2].map((k) => (e.box[k] + e.box[k + 3]) / 2), i * 4);
      U.uPBoxE.set([0, 1, 2].map((k) => (e.box[k + 3] - e.box[k]) / 2 + pad), i * 4);
    });
    // glass slots: the renderer's glass, then every other glass a primitive asks for
    const slots = this._glassSlots();
    const pm = new Float32Array(MAX_PRIMS * 4);
    this.primitives.forEach((p, i) => pm.set([...p.sigma, slots.indexOf(p.glass ?? this.glass)], i * 4));
    U.uPM = pm;
    const table = new Float32Array(32 * MAX_GLASSES);
    slots.forEach((g, k) => { for (let i = 0; i < 32; i++) table[32 * k + i] = this.effectiveIndex(380 + (340 * i) / 31, g); });
    this._top = Math.max(1, ...enc.map((e) => e.bound[1] + e.bound[3])) + 0.5;
    for (const P of [this.programs.photonTrace, this.programs.render, this.programs.bake, this.programs.bakeMask]) {
      P.use();
      for (const [k, v] of Object.entries(U)) P.set(k, v);
      P.set('uPrimCount', enc.length);
      P.set('uSmooth', this.smooth);
      P.set('uNTable', table);
    }
    const geomSig = JSON.stringify([enc, this.smooth, this.sdfVoxels]);
    if (geomSig !== this._geomSig) {
      this._geomSig = geomSig;
      this._geomChanges++;
      this._bakeSdf(enc);
    }
  }

  /**
   * Bake the scene's distance field into a 3D texture over the glass's bounding
   * box. Geometry that changes every frame (animated ripples) gets a coarser
   * grid so re-baking stays cheap.
   */
  _bakeSdf(enc) {
    const gl = this.gl;
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const e of enc) for (let i = 0; i < 3; i++) {
      box[i] = Math.min(box[i], e.box[i]);
      box[i + 3] = Math.max(box[i + 3], e.box[i + 3]);
    }
    if (!enc.length) box.splice(0, 6, -1, -1, -1, 1, 1, 1);
    const pad = this.smooth + 0.05;
    for (let i = 0; i < 3; i++) { box[i] -= pad; box[i + 3] += pad; }
    box[1] = Math.max(box[1], -0.1);                     // nothing below the floor is ever seen
    box[4] = Math.max(box[4], box[1] + 0.2);
    const size = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
    const animatedGeom = this._geomChanges > 3 && this.animated;
    const budget = animatedGeom ? this.sdfVoxels / 6 : this.sdfVoxels;
    const maxDim = Math.min(512, gl.getParameter(gl.MAX_3D_TEXTURE_SIZE));
    const h = Math.cbrt((size[0] * size[1] * size[2]) / budget);
    const dims = size.map((s) => Math.max(4, Math.min(maxDim, Math.ceil(s / h) + 1)));
    const step = size.map((s, i) => s / (dims[i] - 1));
    const key = dims.join('x');
    if (this._sdfKey !== key) {
      if (this.sdfTex) gl.deleteTexture(this.sdfTex);
      this.sdfTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, this.sdfTex);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, dims[0], dims[1], dims[2]);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) {
        gl.texParameteri(gl.TEXTURE_3D, k, v);
      }
      // the nearest primitive per voxel (which glass a ray enters)
      if (this.matTex) gl.deleteTexture(this.matTex);
      this.matTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, this.matTex);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R8UI, dims[0], dims[1], dims[2]);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) {
        gl.texParameteri(gl.TEXTURE_3D, k, v);
      }
      // primitives that can matter per brick of 4 x 4 x 4 voxels
      this._bricks = dims.map((n) => Math.max(1, Math.ceil((n - 1) / 4)));
      if (this.maskTex) gl.deleteTexture(this.maskTex);
      this.maskTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, this.maskTex);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16UI, ...this._bricks);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) {
        gl.texParameteri(gl.TEXTURE_3D, k, v);
      }
      this._sdfKey = key;
      this._bakeFb ??= gl.createFramebuffer();
    }
    const brick = step.map((h) => 4 * h);
    const brickInv = brick.map((b) => 1 / b);
    gl.bindVertexArray(this.emptyVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._bakeFb);
    {
      const M = this.programs.bakeMask;
      M.use();
      M.set('uBakeMin', box.slice(0, 3));
      M.set('uBrick', brick);
      // a primitive further than this beyond the nearest at a brick's centre cannot be the
      // nearest anywhere in it (distance bounds change by at most the half diagonal h
      // between the centre and any point): 2h with 20% to spare, the blend width, a voxel
      const hb = 0.5 * Math.hypot(...brick);
      M.set('uMaskMargin', 2.4 * hb + this.smooth + Math.max(...step));
      gl.viewport(0, 0, this._bricks[0], this._bricks[1]);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, null, 0, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
      for (let z = 0; z < this._bricks[2]; z++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.maskTex, 0, z);
        M.set('uSlice', z);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    }
    for (const P of [this.programs.photonTrace, this.programs.render, this.programs.bake]) {
      P.use();
      P.set('uSdfMin', box.slice(0, 3));
      P.set('uSdfMax', box.slice(3));
      P.set('uBrickInv', brickInv);
      P.texture('uMaskTex', this.maskTex, 6, gl.TEXTURE_3D);
    }
    const B = this.programs.bake;
    B.use();
    B.set('uBakeMin', box.slice(0, 3));
    B.set('uBakeStep', step);
    gl.viewport(0, 0, dims[0], dims[1]);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    for (let z = 0; z < dims[2]; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.sdfTex, 0, z);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, this.matTex, 0, z);
      B.set('uSlice', z);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const voxel = Math.max(...step);
    this.sdfInfo = { dims, voxel, box };
    this._sdfU = {
      uSdfMin: box.slice(0, 3), uSdfMax: box.slice(3),
      uSdfScale: dims.map((n, i) => (n - 1) / (size[i] * n)), uSdfOffset: dims.map((n) => 0.5 / n),
    };
    for (const P of [this.programs.photonTrace, this.programs.render]) {
      P.use();
      P.set('uSdfMin', box.slice(0, 3));
      P.set('uSdfMax', box.slice(3));
      P.set('uSdfScale', dims.map((n, i) => (n - 1) / (size[i] * n)));
      P.set('uSdfOffset', dims.map((n) => 0.5 / n));
      P.set('uSdfBand', 0.6 * voxel);
      P.set('uSdfMargin', 0.25 * voxel);
    }
  }

  /**
   * One frame of photon work, pipelined so every frame costs the same: trace
   * slice k of the current pass and splat band k of the previous pass's mesh.
   * A pass's caustics land in the map one pass after it was traced.
   */
  _photonStep() {
    const gl = this.gl;
    const T = this.programs.photonTrace;
    const N = this.photonGrid;
    if (this._slice === 0) {
      // golden-ratio sequence: evenly covers the spectrum across passes
      const k = this.causticFrames + (this._prevPass ? 1 : 0);
      const u = (0.5 + k * 0.6180339887) % 1;
      const { nm, rgb } = sampleLambda(this._lamTab, this._cwNorm, u);
      const iors = new Float32Array(MAX_GLASSES);
      this._glassSlots().forEach((g, i) => { iors[i] = this.effectiveIndex(nm, g); });
      this._pass = {
        nm,
        iors,
        ior: iors[0],
        absorb: this.absorptionAt(nm),
        dir: this._lightDirSample(k),
        rgb,
        jitter: [Math.random(), Math.random()],
        hits: this._hcur,
        region: [...this.region],
      };
    }
    const S = this._slices, slice = this._slice, NT = this._hitSize;
    const y0 = Math.floor((NT * slice) / S), y1 = Math.floor((NT * (slice + 1)) / S);

    // 1. trace this slice of photons in a fragment pass (each photon once, coherent)
    T.use();
    T.texture('uSdfTex', this.sdfTex, 3, gl.TEXTURE_3D);
    T.set('uGridN', N);
    T.set('uRegion', this.region);
    T.set('uLightDir', this._pass.dir);
    T.set('uTop', this._top);
    T.set('uIorS', this._pass.iors);
    T.set('uLambda', this._pass.nm);
    T.texture('uMatTex', this.matTex, 5, gl.TEXTURE_3D);
    T.texture('uMaskTex', this.maskTex, 6, gl.TEXTURE_3D);
    T.set('uAbsorbL', this._pass.absorb);
    T.set('uJitter', this._pass.jitter);
    gl.bindVertexArray(this.emptyVao);
    for (const [k, v] of Object.entries(this._hitU)) T.set(k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.photonHitsFb[this._pass.hits]);
    gl.viewport(0, 0, NT, NT);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, y0, NT, y1 - y0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.SCISSOR_TEST);

    // 2. splat the same share of the previous pass
    if (this._prevPass) this._splatBand(this._prevPass, slice, S);

    if (++this._slice < S) return;
    this._slice = 0;
    this._prevPass = this._pass;
    this._hcur = 1 - this._hcur;
  }

  /** Rasterise band `band` of `bands` of a traced pass's photon mesh; accumulate after the last. */
  _splatBand(pass, band, bands) {
    const gl = this.gl;
    const P = this.programs.photon, C = this.causticResolution, N = this.photonGrid, TN = this._tiles;
    const r0 = Math.floor((TN * band) / bands), r1 = Math.floor((TN * (band + 1)) / bands);
    if (band === 0) {
      // which tiles touched glass; the rest is bare light, filled in at once
      gl.bindVertexArray(this.emptyVao);
      const F = this.programs.photonTiles.use();
      F.texture('uHits', this.photonHits[pass.hits], 0);
      F.set('uGridN', N);
      for (const [k, v] of Object.entries(this._hitU)) F.set(k, v);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.photonTilesFb);
      gl.viewport(0, 0, TN, TN);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const B = this.programs.photonBase.use();
      B.texture('uTiles', this.photonTiles, 1);
      B.set('uGridN', N);
      B.set('uJitter', pass.jitter);
      B.set('uMapSize', [C, C]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticFrameFb);
      gl.viewport(0, 0, C, C);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    P.use();
    P.texture('uHits', this.photonHits[pass.hits], 0);
    P.texture('uTiles', this.photonTiles, 1);
    P.set('uGridN', N);
    for (const [k, v] of Object.entries(this._hitU)) P.set(k, v);
    P.set('uTileRow0', r0);
    P.set('uRegion', this.region);
    P.set('uJitter', pass.jitter);
    P.set('uColor', pass.rgb);
    P.set('uMaxSpread', this.maxSpread);
    gl.bindVertexArray(this.meshVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticFrameFb);
    gl.viewport(0, 0, C, C);
    if (r1 > r0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, this.meshCount, (r1 - r0) * TN);
      gl.disable(gl.BLEND);
    }
    if (band < bands - 1) return;
    this._accumulateCaustics(pass.region);
  }

  /** Blend the finished pass in causticFrame into the running caustic map. */
  _accumulateCaustics(region) {
    const gl = this.gl, C = this.causticResolution;
    const A = this.programs.accumulate;
    A.use();
    gl.bindVertexArray(this.emptyVao);
    const n = this.causticFrames;
    this._mapRegion = region;
    // when animated, average over ~8 passes so the single-wavelength passes blend to white
    const blend = this.animated ? Math.max(1 / (n + 1), 0.12) : 1 / (n + 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticAccFb[1 - this._ccur]);
    gl.viewport(0, 0, C, C);
    A.texture('uPrev', this.causticAcc[this._ccur], 0);
    A.texture('uFrame', this.causticFrame, 1);
    A.set('uBlend', blend);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this._ccur = 1 - this._ccur;
    this.causticFrames++;
    this._causticView = this.transport === 'waves' && this.waveColorBlur > 0 ? this._smoothColour(region) : null;
  }

  /**
   * Wave mode: the caustic map with its colour averaged over a few wavelengths
   * while each texel keeps its brightness. The magnified wavelength makes each
   * colour's interference fringes visible and slightly offset (real ones are far
   * too fine to see), which would tint every fringe; dispersion's rainbows are
   * broader and survive.
   */
  _smoothColour(region) {
    const gl = this.gl, C = this.causticResolution, B = this.programs.chromaBlur;
    const sigma = this.waveColorBlur * this.waveLength555;
    B.use();
    gl.bindVertexArray(this.emptyVao);
    gl.viewport(0, 0, C, C);
    const src = this.causticAcc[this._ccur];
    for (let pass = 0; pass < 2; pass++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticChromaFb[pass]);
      B.texture('uSrc', pass === 0 ? src : this.causticChroma[0], 0);
      B.texture('uOrig', src, 1);
      B.set('uStep', pass === 0 ? [1, 0] : [0, 1]);
      B.set('uSigma', Math.min(9, Math.max(0.5, (sigma * C) / region[2 + pass])));
      B.set('uPass', pass);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    return this.causticChroma[1];
  }

  /**
   * The wave field's plane across light direction d: the glass's outline as the
   * light sees it (its bounding box projected along d) plus a margin for light it
   * bends outward, and the depth range of the glass along d.
   */
  _wavePlane(d, extra = 0) {
    const b = this.sdfInfo.box, { e1, e2 } = lightFrame(d);
    let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity, w0 = Infinity, w1 = -Infinity;
    for (const x of [b[0], b[3]]) for (const y of [Math.max(0, b[1]), b[4]]) for (const z of [b[2], b[5]]) {
      const u = x * e1[0] + y * e1[1] + z * e1[2], v = x * e2[0] + y * e2[1] + z * e2[2], w = x * d[0] + y * d[1] + z * d[2];
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
      w0 = Math.min(w0, w); w1 = Math.max(w1, w);
    }
    const m = this.waveMargin * Math.max(u1 - u0, v1 - v0) + 0.3 + extra;
    return { plane: [u0 - m, v0 - m, u1 - u0 + 2 * m, v1 - v0 + 2 * m], w0, w1, e1, e2 };
  }

  /** Floor points (x, z) whose position across light d falls in the plane rectangle: their bounding box and depth range. */
  _waveFloor(d, plane, e1, e2) {
    const det = e1[0] * e2[2] - e1[2] * e2[0];
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity, w0 = Infinity, w1 = -Infinity;
    for (const u of [plane[0], plane[0] + plane[2]]) for (const v of [plane[1], plane[1] + plane[3]]) {
      const x = (u * e2[2] - v * e1[2]) / det, z = (e1[0] * v - e2[0] * u) / det;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
      const w = x * d[0] + z * d[2];
      w0 = Math.min(w0, w); w1 = Math.max(w1, w);
    }
    return { region: [x0, z0, x1 - x0, z1 - z0], w0, w1 };
  }

  /**
   * Floor region of the caustic map in wave mode (fixed for the scene): what the
   * field can reach from any point of the light's disc. Outside it the floor gets
   * the bare light.
   */
  _waveRegion() {
    const d = this.lightDir, b = this.sdfInfo.box;
    const jitter = Math.tan((this.lightSize / 2) * DEG) * Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    const P = this._wavePlane(d, jitter);
    return this._waveFloor(d, P.plane, P.e1, P.e2).region;
  }

  /** Effective wavelength at 555 nm, scene units. */
  get waveLength555() {
    if (this.wavelength) return this.wavelength;
    const r = this._wavePlane(this.lightDir).plane;
    // 2.5 cells: the grid then holds light bent up to ~60 degrees at every wavelength
    return 2.5 * this.waveScale * (Math.max(r[2], r[3]) / this.waveGrid);
  }

  /** Set up the next wave propagation: two wavelengths half the spectrum apart, a point of the light's disc. */
  _startWavePass() {
    const k = this.causticFrames;
    const u = (0.5 + k * 0.6180339887) % 1;
    // one from each half of the wavelength density
    const samples = [u / 2, (u + 1) / 2].map((v) => sampleLambda(this._lamTab, this._cwNorm, v));
    const nms = samples.map((x) => x.nm);
    const dir = this._lightDirSample(k);
    const P = this._wavePlane(dir);
    const floor = this._waveRegion();
    this._waveRegionUsed = floor;
    // glass layers across the glass's depth; free-space planes on to the far end of the floor region
    const M = Math.min(160, Math.max(4, Math.ceil((P.w1 - P.w0) / this.waveLayer)));
    const layers = new Array(M).fill((P.w1 - P.w0) / M);
    const fl = this._waveFloor(dir, P.plane, P.e1, P.e2);
    // free-space planes: the light's pattern changes more slowly far from the glass, so
    // their spacing grows with the distance (one layer near it, 15% of the distance far away)
    const free = [];
    for (let w = P.w1; w < fl.w1 && free.length < 64;) {
      w = Math.min(fl.w1, w + Math.max(this.waveLayer, 0.15 * (w - P.w1)));
      free.push(w);
    }
    const l555 = this.waveLength555;
    // The magnified wavelength magnifies how differently each colour diffracts too: fringes
    // of red, green and blue land apart, where real light's are far too fine to see. So by
    // default every colour diffracts at the 555 nm scale; the glass's index at each wavelength
    // still bends the colours apart, so dispersion makes the rainbows.
    const ns = nms.map((nm) => this.effectiveIndex(nm));
    const [w1, w2] = samples.map((x) => x.rgb);
    this._waveInfo = { layers: M, free: free.length, plane: P.plane, floor };
    return this._waves.propagate({
      dir, plane: P.plane, wStart: P.w0, layers, free, floor,
      lambda: nms.map((nm) => l555 * (1 + this.waveChroma * (nm / 555 - 1))),
      n: ns,
      absorb: nms.map((nm) => this.absorptionAt(nm)),
      matAbs: this._waveTints(nms),
      w1, w2,
      sdf: () => ({ tex: this.sdfTex, matTex: this.matTex, ...this._sdfU }),
      out: this.causticFrameFb, outSize: this.causticResolution,
    });
  }

  /** Each primitive's tint at the two wavelengths of a wave pass (extra absorption, 1/unit). */
  _waveTints(nms) {
    const out = new Float32Array(32);
    const band = (nm) => { const b = 1 - smooth(455, 530, nm), r = smooth(560, 625, nm); return [r, 1 - b - r, b]; };
    this.primitives.forEach((p, i) => {
      const s = p.sigma;
      nms.forEach((nm, k) => { const w = band(nm); out[2 * i + k] = s[0] * w[0] + s[1] * w[1] + s[2] * w[2]; });
    });
    return out;
  }

  /** One frame of wave work: a bounded number of GPU passes of the current propagation. */
  _waveStep() {
    if (!this._waves || this._waves.N !== this.waveGrid || this._waves.requestedHalf !== this.waveHalf) {
      this._waves?.destroy();
      this._waves = new WaveOptics(this.gl, this.waveGrid, this.waveHalf);
      this._waves.requestedHalf = this.waveHalf;
      this._waveGen = null;
    }
    // the frame budget's photon slicing (1..8) scales the wave work per frame; 16-bit
    // passes cost about 0.6 of 32-bit ones, so as many more fit in the same time
    const perFrame = this._waves.half ? 320 : 192;
    let budget = this.waveBudget === 'auto' ? Math.ceil(perFrame / this._slices) : Math.max(1, Math.round(this.waveBudget));
    while (budget-- > 0) {
      this._waveGen ??= this._startWavePass();
      if (this._waveGen.next().done) {
        this._waveGen = null;
        this._accumulateCaustics(this._waveRegionUsed);
      }
    }
  }

  /** Trace one pixel per divisor x divisor block, then resolve into the accumulation. */
  _renderPass() {
    const gl = this.gl;
    const D = this._divisor;
    this._order ??= blockOrder(D);
    const offset = this._order[this._blockStep % this._order.length];
    // a full round of block offsets gives every pixel a sample; after that, contiguous
    // 8 x 8 tiles are traced instead of scattered pixels (alike paths run together on the GPU:
    // about twice as fast per sample at 1/9 of the pixels)
    if (this._blockStep >= D * D) this._covered = true;
    this._blockStep++;
    const tiled = this._covered || D === 1;
    const groups = [Math.ceil(this._rw / (8 * D)), Math.ceil(this._rh / (8 * D))];
    const sx = shuffle(groups[0]), sy = shuffle(groups[1]);
    const sw = tiled ? groups[0] * 8 : Math.ceil(this._rw / D);
    const sh = tiled ? groups[1] * 8 : Math.ceil(this._rh / D);

    const P = this.programs.render;
    const cam = this.cameraBasis();
    P.use();
    gl.bindVertexArray(this.emptyVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sampleFb);
    gl.viewport(0, 0, sw, sh);
    P.texture('uCaustic', this._causticView ?? this.causticAcc[this._ccur], 0);
    P.texture('uSdfTex', this.sdfTex, 3, gl.TEXTURE_3D);
    P.texture('uMatTex', this.matTex, 5, gl.TEXTURE_3D);
    P.texture('uMaskTex', this.maskTex, 6, gl.TEXTURE_3D);
    P.set('uMaxBounces', Math.max(2, Math.round(this.maxBounces)));
    P.set('uCausticSize', [this.causticResolution, this.causticResolution]);
    P.set('uRegion', this._mapRegion ?? this.region);
    P.set('uRes', [this._rw, this._rh]);
    P.set('uDiv', D);
    P.set('uOffset', offset);
    P.set('uTiled', tiled);
    P.set('uGroups', groups);
    P.set('uPerm', [sx[0], sy[0]]);
    P.set('uFrame', this._frameNo + 1);
    P.set('uCamPos', cam.pos);
    P.set('uCamRight', cam.right);
    P.set('uCamUp', cam.up);
    P.set('uCamFwd', cam.fwd);
    P.set('uTanHalfFov', Math.tan((this.camera.fov * DEG) / 2));
    P.set('uAperture', this.aperture);
    P.set('uFocus', Math.max(0.1, this.camera.distance + this.focusOffset));
    P.set('uCWNorm', this._cwNorm);
    P.set('uLamTab', this._lamTab);
    P.set('uLightDir', this.lightDir);
    P.set('uLightIntensity', this.lightIntensity);
    P.set('uLightColor', this.lightColor);
    P.set('uSpot', this.spot);
    P.set('uAbsorb', this.absorption);
    P.set('uTint', this.glassTint);
    P.set('uFloorTone', this.floorTone);
    P.set('uFloorGloss', this.floorGloss);
    P.set('uFloorRough', Math.max(0.02, this.floorRoughness));
    P.set('uAmbient', this.ambient);
    P.set('uIndirect', this.indirect);
    const top = roomIrradiance(topRadiance)[0] * this.topLight;
    P.set('uRoomIrr', roomIrradiance().map((v) => v * this.ambient + top));
    P.set('uTopLight', this.topLight);
    // key light disc: same total power as before whatever its size
    const sunR = Math.max(0.25, this.lightSize / 2) * DEG;
    P.set('uSunCos', Math.cos(sunR));
    P.set('uSunRadiance', 0.42 / (Math.PI * sunR * sunR));
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const R = this.programs.resolve;
    R.use();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.viewAccFb[1 - this._cur]);
    gl.viewport(0, 0, this._rw, this._rh);
    R.texture('uPrev', this.viewAcc[this._cur], 0);
    R.texture('uSample', this.sampleTex, 1);
    R.set('uDiv', D);
    R.set('uOffset', offset);
    R.set('uTiled', tiled);
    R.set('uGroups', groups);
    R.set('uPermInv', [sx[1], sy[1]]);
    R.set('uSampleSize', [sw, sh]);
    R.set('uReset', this._viewFrames === 0);
    // when animated, keep the same response per second however sparse the tracing is
    const minBlend = this.animated ? 1 - Math.pow(0.75, D * D) : 0;
    R.set('uMinBlend', minBlend);
    // samples a pixel effectively averages (a running blend with weight w holds about (2 - w) / w)
    this._effSamples = minBlend > 0 ? Math.min(this.samples + 1 / (D * D), (2 - minBlend) / minBlend) : Infinity;
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this._cur = 1 - this._cur;
    this._viewFrames++;
    this.samples += 1 / (D * D);
  }

  /**
   * Noise reduction of the accumulated image, fading as samples build up so the
   * converged image is untouched. Colour is filtered at half resolution with an
   * edge-avoiding a-trous filter guided by brightness and by the local colour noise,
   * over up to ~60 px at 1 sample per pixel and less as samples build up (none from
   * 256), then put back on each full-resolution pixel's own brightness. 'full' also
   * blends in the filtered brightness, fully below 4 samples, none from 64.
   */
  _denoise(src) {
    if (this.denoise !== 'color' && this.denoise !== 'full') return src;
    const spp = Math.max(Math.min(this.samples, this._effSamples ?? Infinity), 0.25);
    const levels = Math.max(0, Math.min(4, Math.ceil(Math.log2(16 / Math.sqrt(spp)))));
    if (levels === 0) return src;
    const full = this.denoise === 'full';
    const gl = this.gl;
    const P = this.programs;
    gl.viewport(0, 0, this._lw, this._lh);
    P.denoiseDown.use();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.denoiseLowFb[0]);
    P.denoiseDown.texture('uSrc', src, 0);
    // Until every pixel has a sample, the untraced ones are stretched into blobs from
    // pixels this far apart. The blob-scale noise estimate counts by the cube of their
    // share: it matters most in the first frames, and fades before it can blur real
    // colour gradients that its wider window also picks up.
    P.denoiseDown.set('uSpacing', this._divisor);
    P.denoiseDown.set('uBlob', Math.pow(Math.max(0, 1 - this.samples), 3));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const D = P.denoise.use();
    D.set('uMode', full ? 1 : 0);
    // brightness differences still treated as the same surface: wide while noisy
    D.set('uSigma', full ? 0.6 : 1 + 3 * Math.sqrt(8 / Math.max(spp, 8)));
    D.set('uRobust', 3);      // a tap's brightness counts at most 3x this pixel's
    D.set('uChromaK', 4);
    for (let i = 0; i < levels; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.denoiseLowFb[(i + 1) & 1]);
      D.texture('uSrc', this.denoiseLow[i & 1], 0);
      D.set('uStep', 1 << i);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.viewport(0, 0, this._rw, this._rh);
    const U = P.denoiseUp.use();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.denoiseFb[0]);
    U.texture('uSrc', src, 0);
    U.texture('uLow', this.denoiseLow[levels & 1], 1);
    U.set('uMix', full ? Math.min(1, Math.max(0, Math.log2(64 / spp) / 4)) : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return this.denoiseTex[0];
  }

  _post(time) {
    const gl = this.gl;
    gl.bindVertexArray(this.emptyVao);
    const hdr = this._denoise(this.viewAcc[this._cur]);

    const B = this.programs.bright;
    B.use();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomAFb);
    gl.viewport(0, 0, this._bw, this._bh);
    B.texture('uSrc', hdr, 0);
    B.set('uSrcSize', [this._rw, this._rh]);
    B.set('uExposure', this.exposure);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const Bl = this.programs.blur;
    Bl.use();
    for (const s of [1, 2.5]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomBFb);
      Bl.texture('uSrc', this.bloomA, 0);
      Bl.set('uDir', [s / this._bw, 0]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomAFb);
      Bl.texture('uSrc', this.bloomB, 0);
      Bl.set('uDir', [0, s / this._bh]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    const C = this.programs.composite;
    C.use();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    C.texture('uHdr', hdr, 0);
    C.texture('uBloom', this.bloomA, 1);
    C.set('uHdrSize', [this._rw, this._rh]);
    C.set('uExposure', this.exposure);
    C.set('uBloomStrength', this.bloom);
    C.set('uChromatic', this.chromatic);
    C.set('uGrain', this.grain);
    C.set('uVignette', this.vignette);
    C.set('uTime', time);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
