import { createContext, Program, createTexture, createFramebuffer, clearTexture } from './gl.js';
import {
  fullscreenVS, materialFS, stepFS, displayFS, probeFS,
  MAX_SHAPES, MAX_MATERIALS, MAX_SOURCES, VERT_TEX_WIDTH,
} from './shaders.js';
import { spectralWeights, visibleSpectrum } from './color.js';
import { Vacuum } from './materials.js';
import { Shape } from './shapes.js';

const SPEED_OF_LIGHT = 0.299792458; // µm per femtosecond
const TAU = Math.PI * 2;
const VIEWS = { intensity: 0, waves: 1, field: 2 };

/**
 * A 2D full-wave light simulator running on the GPU.
 *
 * Solves Maxwell's equations for TM (E_z) polarisation, which in 2D reduce
 * exactly to the scalar wave equation  ∇²E = (n/c)² ∂²E/∂t².  Several
 * wavelengths run side by side (four per RGBA texture), each with its own
 * refractive index, and are combined into a colour image through the CIE
 * colour matching functions.
 */
export class LightSim {
  constructor(canvas, opts = {}) {
    const {
      width = 28,
      height = 15.75,
      resolution = 40,
      wavelengths = visibleSpectrum(8),
      courant = 0.5,
      stepsPerFrame = 10,
      absorbingLayer = 1.2,
      absorbingStrength,
      dispersionScale = 1,
      exposure = 0.8,
      view = 'intensity',
      background = Vacuum,
      averagingPeriods = 5,
      overlay = 1,
    } = opts;

    this.canvas = canvas;
    const { gl, floatLinear } = createContext(canvas);
    this.gl = gl;
    this.floatLinear = floatLinear;

    this.width = width;
    this.height = height;
    this.resolution = resolution;
    this.nx = Math.round(width * resolution);
    this.ny = Math.round(height * resolution);
    this.courant = courant;
    if (courant > 0.6) throw new Error('lightjs: courant must be <= 0.6 for stability');
    this.stepsPerFrame = stepsPerFrame;
    this.absorbingLayer = absorbingLayer;
    // PML peak damping for a theoretical normal-incidence reflection of ~1e-6
    // (quadratic grading: R = exp(-2 zmax W / (3 c))).
    this.absorbingStrength = absorbingStrength ?? (3 * courant * Math.log(1e6)) / (2 * absorbingLayer * resolution);
    this.dispersionScale = dispersionScale;
    this.exposure = exposure;
    this.view = view;
    this.background = background;
    this.averagingPeriods = averagingPeriods;
    this.overlay = overlay;

    this.shapes = [];
    this.sources = [];
    this.stepCount = 0;
    this.running = false;
    this.paused = false;
    this.onFrame = null;
    this.stats = { fps: 0, stepsPerSecond: 0, cellUpdatesPerSecond: 0 };

    this.vao = gl.createVertexArray();
    this.programs = {
      material: new Program(gl, fullscreenVS, materialFS),
      step: new Program(gl, fullscreenVS, stepFS),
      display: new Program(gl, fullscreenVS, displayFS),
      probe: new Program(gl, fullscreenVS, probeFS),
    };
    this.vertTex = null;
    this.vertRows = 0;
    this._signature = '';
    this._groups = [];
    this.setWavelengths(wavelengths);

    this._fitCanvas();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this._fitCanvas());
      this._ro.observe(canvas);
    }
  }

  // ---------------------------------------------------------------- scene

  /** Add shapes and/or sources. Returns the first item for convenience. */
  add(...items) {
    for (const it of items.flat()) {
      if (it instanceof Shape) this.shapes.push(it);
      else this.sources.push(it);
    }
    return items[0];
  }

  remove(item) {
    this.shapes = this.shapes.filter((s) => s !== item);
    this.sources = this.sources.filter((s) => s !== item);
  }

  clear() {
    this.shapes = [];
    this.sources = [];
  }

  /** Topmost shape containing the point (µm), or null. */
  shapeAt(x, y) {
    for (let i = this.shapes.length - 1; i >= 0; i--) if (this.shapes[i].contains(x, y)) return this.shapes[i];
    return null;
  }

  /** Time step in femtoseconds. */
  get dt() {
    return this.courant / (this.resolution * SPEED_OF_LIGHT);
  }

  /** Simulated time in femtoseconds. */
  get time() {
    return this.stepCount * this.dt;
  }

  setWavelengths(wavelengths) {
    if (!wavelengths.length || wavelengths.length > 12) throw new Error('lightjs: 1 to 12 wavelengths');
    this.wavelengths = [...wavelengths];
    this._buildGroups();
    this._signature = '';
    this.reset();
  }

  /** Zero all fields and restart the clock. */
  reset() {
    const gl = this.gl;
    for (const g of this._groups) {
      for (const t of [...g.field, ...g.int, ...g.psx, ...g.psy]) clearTexture(gl, t);
    }
    this.stepCount = 0;
  }

  /** Clear only the time-averaged intensity. */
  resetIntensity() {
    for (const g of this._groups) for (const t of g.int) clearTexture(this.gl, t);
  }

  // ------------------------------------------------------------- run loop

  start() {
    if (this.running) return;
    this.running = true;
    let last = performance.now();
    let acc = 0, frames = 0, steps = 0;
    const loop = (now) => {
      if (!this.running) return;
      const n = this.paused ? 0 : this.stepsPerFrame;
      this.advance(n);
      this.render();
      frames++;
      steps += n;
      acc += now - last;
      last = now;
      if (acc > 500) {
        this.stats.fps = (frames * 1000) / acc;
        this.stats.stepsPerSecond = (steps * 1000) / acc;
        this.stats.cellUpdatesPerSecond = this.stats.stepsPerSecond * this.nx * this.ny * this.wavelengths.length;
        acc = 0; frames = 0; steps = 0;
      }
      if (this.onFrame) this.onFrame(this);
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this._raf);
  }

  /** Advance the simulation by n time steps. */
  advance(n = 1) {
    this._syncMaterials();
    if (n <= 0) return;
    const gl = this.gl;
    const P = this.programs.step;
    P.use();
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.nx, this.ny);
    gl.disable(gl.BLEND);

    const src = this._sourceUniforms();
    P.set('uSize', [this.nx, this.ny]);
    P.set('uCourant', this.courant);
    P.set('uPmlWidth', this.absorbingLayer * this.resolution);
    P.set('uPmlMax', this.absorbingStrength);
    P.set('uSrcCount', src.count);
    P.set('uSrcA', src.a);
    P.set('uSrcB', src.b);
    P.set('uSrcC', src.c);
    const maxLambda = Math.max(...this.wavelengths) * this.resolution / 1000;
    P.set('uIntAlpha', 1 / (this.averagingPeriods * maxLambda / this.courant));

    const phase = new Float32Array(4);
    for (let s = 0; s < n; s++) {
      const k = this.stepCount;
      const fbIndex = k % 6;
      for (const g of this._groups) {
        for (let c = 0; c < 4; c++) phase[c] = (g.omega[c] * k) % TAU;
        gl.bindFramebuffer(gl.FRAMEBUFFER, g.stepFbos[fbIndex]);
        P.texture('uCurr', g.field[k % 3], 0);
        P.texture('uPrev', g.field[(k + 2) % 3], 1);
        P.texture('uCoef', g.coef, 2);
        P.texture('uAux', g.aux, 3);
        P.texture('uInt', g.int[k % 2], 4);
        P.texture('uPsx', g.psx[k % 2], 5);
        P.texture('uPsy', g.psy[k % 2], 6);
        P.set('uStep', k);
        P.set('uPhase', phase);
        P.set('uOmega', g.omega);
        P.set('uLambda', g.lambdaCells);
        P.set('uAmp', g.amp);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      this.stepCount++;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Draw the current state to the canvas. */
  render() {
    this._syncMaterials();
    const gl = this.gl;
    const P = this.programs.display;
    P.use();
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    const mode = VIEWS[this.view] ?? 0;
    const k = this.stepCount;
    const G = this._groups.length;
    for (let i = 0; i < 3; i++) {
      const g = this._groups[Math.min(i, G - 1)];
      P.texture('uI' + i, mode === 0 ? g.int[k % 2] : g.field[k % 3], i);
    }
    P.texture('uAux', this._groups[0].aux, 3);
    P.set('uWR', this._weights.r);
    P.set('uWG', this._weights.g);
    P.set('uWB', this._weights.b);
    P.set('uLum', this._weights.lum);
    P.set('uGroups', G);
    P.set('uMode', mode);
    P.set('uExposure', this.exposure);
    P.set('uOverlay', this.overlay);
    P.set('uSize', [this.nx, this.ny]);
    P.set('uBackground', [0.004, 0.006, 0.012]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Sample the time-averaged intensity along a segment (µm).
   * Returns { count, wavelengths, spectral (count × nλ), rgb (count × 3, linear), luminance }.
   * Intensity is relative: a unit-amplitude plane wave has intensity 1 per channel.
   */
  probe(x0, y0, x1, y1, count = 256) {
    const gl = this.gl;
    const G = this._groups.length;
    if (!this._probe || this._probe.count !== count || this._probe.G !== G) {
      if (this._probe) { gl.deleteTexture(this._probe.tex); gl.deleteFramebuffer(this._probe.fb); }
      const tex = createTexture(gl, count, G);
      this._probe = { tex, fb: createFramebuffer(gl, [tex]), count, G, buf: new Float32Array(count * G * 4) };
    }
    const P = this.programs.probe;
    P.use();
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._probe.fb);
    const r = this.resolution, H = this.height;
    P.set('uA', [x0 * r, (H - y0) * r]);
    P.set('uB', [x1 * r, (H - y1) * r]);
    P.set('uCount', count);
    P.set('uSize', [this.nx, this.ny]);
    this._groups.forEach((g, i) => {
      gl.viewport(0, i, count, 1);
      P.texture('uTex', g.int[this.stepCount % 2], 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    gl.readPixels(0, 0, count, G, gl.RGBA, gl.FLOAT, this._probe.buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const nl = this.wavelengths.length;
    const buf = this._probe.buf;
    const spectral = new Float32Array(count * nl);
    const rgb = new Float32Array(count * 3);
    const luminance = new Float32Array(count);
    const w = this._weights;
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < nl; c++) {
        const v = buf[(Math.floor(c / 4) * count + i) * 4 + (c % 4)];
        spectral[i * nl + c] = v;
        rgb[i * 3] += w.r[c] * v;
        rgb[i * 3 + 1] += w.g[c] * v;
        rgb[i * 3 + 2] += w.b[c] * v;
        luminance[i] += w.lum[c] * v;
      }
    }
    return { count, wavelengths: this.wavelengths, spectral, rgb, luminance };
  }

  /** Convert canvas client coordinates to simulation µm. */
  clientToSim(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    return [((clientX - r.left) / r.width) * this.width, ((clientY - r.top) / r.height) * this.height];
  }

  /** Refractive index a material has in this simulation (after dispersionScale). */
  effectiveIndex(material, nm) {
    if (material.conductor) return 1;
    const nd = material.index(587.6);
    return nd + this.dispersionScale * (material.index(nm) - nd);
  }

  destroy() {
    this.stop();
    this._ro?.disconnect();
    this._disposeGroups();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  // ------------------------------------------------------------- internals

  _fitCanvas() {
    const c = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth ? Math.round(c.clientWidth * dpr) : this.nx;
    const h = c.clientHeight ? Math.round(c.clientHeight * dpr) : this.ny;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
  }

  _disposeGroups() {
    const gl = this.gl;
    for (const g of this._groups) {
      [...g.field, ...g.int, ...g.psx, ...g.psy, g.coef, g.aux].forEach((t) => gl.deleteTexture(t));
      [...g.stepFbos, g.matFbo].forEach((f) => gl.deleteFramebuffer(f));
    }
    this._groups = [];
  }

  _buildGroups() {
    const gl = this.gl;
    this._disposeGroups();
    const wl = this.wavelengths;
    const G = Math.ceil(wl.length / 4);
    const sw = spectralWeights(wl);
    const pad = (arr) => {
      const out = new Float32Array(12);
      out.set(arr);
      return out;
    };
    this._weights = { r: pad(sw.r), g: pad(sw.g), b: pad(sw.b), lum: pad(sw.lum) };
    const filter = this.floatLinear ? gl.LINEAR : gl.NEAREST;
    for (let gi = 0; gi < G; gi++) {
      const lambdaNm = new Float32Array(4);
      const lambdaCells = new Float32Array(4);
      const omega = new Float32Array(4);
      const amp = new Float32Array(4);
      for (let c = 0; c < 4; c++) {
        const nm = wl[gi * 4 + c];
        if (nm === undefined) continue;
        lambdaNm[c] = nm;
        lambdaCells[c] = (nm / 1000) * this.resolution;
        omega[c] = (TAU * this.courant) / lambdaCells[c];
        amp[c] = 1;
      }
      const tex = () => createTexture(gl, this.nx, this.ny, { filter });
      const field = [tex(), tex(), tex()];
      const int = [tex(), tex()];
      const psx = [tex(), tex()];
      const psy = [tex(), tex()];
      const coef = createTexture(gl, this.nx, this.ny);
      const aux = createTexture(gl, this.nx, this.ny);
      const stepFbos = [];
      for (let k = 0; k < 6; k++) {
        const n2 = (k + 1) % 2;
        stepFbos.push(createFramebuffer(gl, [field[(k + 1) % 3], int[n2], psx[n2], psy[n2]]));
      }
      const matFbo = createFramebuffer(gl, [coef, aux]);
      this._groups.push({ lambdaNm, lambdaCells, omega, amp, field, int, psx, psy, coef, aux, stepFbos, matFbo });
    }
  }

  _materialSignature(prims) {
    const parts = [this.dispersionScale, this.background.id, this.wavelengths.join(',')];
    for (const p of prims) {
      const m = p.material;
      parts.push(m.id, m.conductor ? 1 : 0, m.index(550), m.absorption, p.type);
      if (p.type === 'polygon') parts.push(p.points.map((q) => q[0].toFixed(4) + ',' + q[1].toFixed(4)).join(';'));
      else parts.push(p.x, p.y, p.r, p.hw, p.hh, p.a);
    }
    return parts.join('|');
  }

  _syncMaterials() {
    let prims = this.shapes.flatMap((s) => s.primitives()).filter((p) => p.material);
    if (prims.length > MAX_SHAPES) {
      console.warn(`lightjs: only ${MAX_SHAPES} primitives supported; extra ignored`);
      prims = prims.slice(0, MAX_SHAPES);
    }
    const sig = this._materialSignature(prims);
    if (sig === this._signature) return;
    this._signature = sig;
    this._rebuildMaterials(prims);
  }

  _rebuildMaterials(prims) {
    const gl = this.gl;
    const r = this.resolution, H = this.height;
    const mats = [];
    const matIndex = (m) => {
      let i = mats.indexOf(m);
      if (i < 0) {
        if (mats.length >= MAX_MATERIALS) throw new Error(`lightjs: at most ${MAX_MATERIALS} materials`);
        i = mats.push(m) - 1;
      }
      return i;
    };

    const A = new Float32Array(MAX_SHAPES * 4);
    const B = new Float32Array(MAX_SHAPES * 4);
    const verts = [];
    prims.forEach((p, i) => {
      const m = matIndex(p.material);
      if (p.type === 'circle') {
        A.set([0, m, p.x * r, (H - p.y) * r], i * 4);
        B.set([p.r * r, 0, 0, 0], i * 4);
      } else if (p.type === 'rect') {
        A.set([1, m, p.x * r, (H - p.y) * r], i * 4);
        B.set([p.hw * r, p.hh * r, Math.cos(p.a), -Math.sin(p.a)], i * 4);
      } else {
        const start = verts.length / 2;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [px, py] of p.points) {
          const cx = px * r, cy = (H - py) * r;
          verts.push(cx, cy);
          x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx); y1 = Math.max(y1, cy);
        }
        A.set([2, m, start, p.points.length], i * 4);
        B.set([x0, y0, x1, y1], i * 4);
      }
    });

    // polygon vertex texture
    const nv = Math.max(verts.length / 2, 1);
    const rows = Math.ceil(nv / VERT_TEX_WIDTH);
    const data = new Float32Array(rows * VERT_TEX_WIDTH * 2);
    data.set(verts);
    if (!this.vertTex || rows !== this.vertRows) {
      if (this.vertTex) gl.deleteTexture(this.vertTex);
      this.vertTex = createTexture(gl, VERT_TEX_WIDTH, rows, { internalFormat: gl.RG32F, format: gl.RG });
      this.vertRows = rows;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.vertTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, VERT_TEX_WIDTH, rows, gl.RG, gl.FLOAT, data);

    const P = this.programs.material;
    P.use();
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.nx, this.ny);
    P.set('uShapeCount', prims.length);
    P.set('uShapeA', A);
    P.set('uShapeB', B);
    P.set('uCourant', this.courant);
    P.texture('uVerts', this.vertTex, 0);

    const auxOf = (m) => {
      if (m.conductor) return [0, 1, 0, 0];
      const n = m.index(550);
      return [m.absorption * (1 / r) * this.courant / n, 0, n - 1, 0];
    };

    for (const g of this._groups) {
      const epsOf = (m) => Array.from(g.lambdaNm, (nm) => (nm ? this.effectiveIndex(m, nm) ** 2 : 1));
      const E = new Float32Array(MAX_MATERIALS * 4);
      const X = new Float32Array(MAX_MATERIALS * 4);
      mats.forEach((m, i) => {
        E.set(epsOf(m), i * 4);
        X.set(auxOf(m), i * 4);
      });
      P.set('uMatEps', E);
      P.set('uMatAux', X);
      P.set('uBgEps', epsOf(this.background));
      P.set('uBgAux', auxOf(this.background));
      P.set('uOmega', g.omega);
      gl.bindFramebuffer(gl.FRAMEBUFFER, g.matFbo);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  _sourceUniforms() {
    const a = new Float32Array(MAX_SOURCES * 4);
    const b = new Float32Array(MAX_SOURCES * 4);
    const c = new Float32Array(MAX_SOURCES * 4);
    const r = this.resolution, H = this.height, dt = this.dt;
    const t = this.stepCount;
    let count = 0;
    for (const s of this.sources) {
      if (!s.enabled || count >= MAX_SOURCES) continue;
      const i = count * 4;
      const type = s.type === 'point' ? 1 : 0;
      a.set([type, s.x * r, (H - s.y) * r, -((s.angle ?? 0) * Math.PI) / 180], i);
      b.set([((s.width ?? 0) / 2) * r, (s.waist ?? 0) * r, s.amplitude, s.directional ? 1 : 0], i);
      if (s.pulse) {
        const tau = s.pulse.duration / dt;
        const delay = (s.pulse.delay ?? 3 * s.pulse.duration) / dt;
        let t0 = delay;
        if (s.pulse.repeat && t > delay) {
          const per = s.pulse.repeat / dt;
          t0 = delay + Math.round((t - delay) / per) * per;
        }
        c.set([1, t0, tau, s.phase], i);
      } else {
        c.set([0, 0, 1, s.phase], i);
      }
      count++;
    }
    return { a, b, c, count };
  }
}
