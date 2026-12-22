import { createContext, Program, createTexture, createFramebuffer } from '../gl.js';
import { cieXYZ, xyzToLinearSRGB } from '../color.js';
import { BK7 } from '../materials.js';
import {
  MAX_PRIMS, photonVS, photonFS, fullscreenVS, accumulateFS, renderFS, brightFS, blurFS, compositeFS,
} from './glsl.js';

const DEG = Math.PI / 180;
const LAMBDA_MIN = 390, LAMBDA_MAX = 700;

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

const sub = (a, b) => a.map((v, i) => v - b[i]);
const norm = (a) => { const l = Math.hypot(...a); return a.map((v) => v / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * Real-time spectral caustics in 3D.
 *
 * Light transport is split in two GPU passes that both converge progressively:
 *  1. Photon pass: a grid of rays from a directional light is traced through
 *     the glass (refraction, Fresnel loss, total internal reflection) at a few
 *     random wavelengths per frame. The grid is rasterised as a mesh onto the
 *     floor with intensity = source area / landed area, so caustics come out
 *     sharp instead of speckled.
 *  2. Camera pass: a spectral path tracer (one wavelength per sample) renders
 *     the glass with depth of field; the floor is lit by the caustic map.
 * Then bloom, lens chromatic aberration, ACES tone mapping, vignette and grain.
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
      absorption: 0.03,
      smooth: 0.15,
      lightElevation: 28,
      lightAzimuth: 0,
      lightIntensity: 2.2,
      lightColor: [1, 1, 1],
      spot: [0, 1.5, 6],
      region: [-8, -6, 16, 16],
      causticResolution: 1024,
      photonGrid: 448,
      wavelengthsPerFrame: 1,
      causticPasses: 360,
      renderScale: 1,
      maxSamples: 4096,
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
    this.samples = 0;
    this.causticFrames = 0;
    this.running = false;
    this.onBeforeFrame = null;
    this.onFrame = null;
    this.stats = { fps: 0 };
    this._cwNorm = spectrumNorm();
    this._sceneSig = '';
    this._viewSig = '';
    this._cur = 0;
    this._ccur = 0;

    this.programs = {
      photon: new Program(gl, photonVS, photonFS),
      accumulate: new Program(gl, fullscreenVS, accumulateFS),
      render: new Program(gl, fullscreenVS, renderFS),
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

  /** Direction the light travels (unit vector, pointing down). */
  get lightDir() {
    const e = this.lightElevation * DEG, a = this.lightAzimuth * DEG;
    return [Math.sin(a) * Math.cos(e), -Math.sin(e), Math.cos(a) * Math.cos(e)];
  }

  /** Refractive index used for a wavelength (after dispersionScale). */
  effectiveIndex(nm) {
    const nd = this.glass.index(587.6);
    return nd + this.dispersionScale * (this.glass.index(nm) - nd);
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
    let last = performance.now(), frames = 0, acc = 0;
    const loop = (now) => {
      if (!this.running) return;
      if (this.onBeforeFrame) this.onBeforeFrame(now / 1000);
      this.frame(now / 1000);
      frames++;
      acc += now - last;
      last = now;
      if (acc > 500) { this.stats.fps = (frames * 1000) / acc; frames = 0; acc = 0; }
      if (this.onFrame) this.onFrame(this);
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this._raf);
  }

  destroy() {
    this.stop();
    this._ro?.disconnect();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  /** Render one frame: refine caustics and the image, then post-process. */
  frame(time = performance.now() / 1000) {
    this._resize();
    const sceneSig = this._sceneSignature();
    if (sceneSig !== this._sceneSig) {
      this._sceneSig = sceneSig;
      this.causticFrames = 0;
      this.samples = 0;
      this._uploadScene();
    }
    const viewSig = JSON.stringify([this.camera, this.aperture, this.focusOffset, this._rw, this._rh]);
    if (viewSig !== this._viewSig) {
      this._viewSig = viewSig;
      this.samples = 0;
    }
    if (this.animated || this.causticFrames < this.causticPasses) this._photonPass();
    if (this.animated || this.samples < this.maxSamples) this._renderPass();
    this._post(time);
  }

  // ------------------------------------------------------------- internals

  _buildMesh() {
    const gl = this.gl;
    const N = this.photonGrid;
    const idx = new Uint32Array((N - 1) * (N - 1) * 6);
    let k = 0;
    for (let j = 0; j < N - 1; j++) {
      for (let i = 0; i < N - 1; i++) {
        const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
        idx[k++] = a; idx[k++] = b; idx[k++] = c;
        idx[k++] = b; idx[k++] = d; idx[k++] = c;
      }
    }
    this.meshVao = gl.createVertexArray();
    gl.bindVertexArray(this.meshVao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.meshCount = idx.length;
  }

  _buildCausticTargets() {
    const gl = this.gl;
    const C = this.causticResolution;
    this.causticFrame = createTexture(gl, C, C, { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT });
    this.causticFrameFb = createFramebuffer(gl, [this.causticFrame]);
    this.causticAcc = [createTexture(gl, C, C), createTexture(gl, C, C)];
    this.causticAccFb = this.causticAcc.map((t) => createFramebuffer(gl, [t]));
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
      [...this.viewAcc, this.bloomA, this.bloomB].forEach((t) => gl.deleteTexture(t));
      [...this.viewAccFb, this.bloomAFb, this.bloomBFb].forEach((f) => gl.deleteFramebuffer(f));
    }
    this.viewAcc = [createTexture(gl, rw, rh), createTexture(gl, rw, rh)];
    this.viewAccFb = this.viewAcc.map((t) => createFramebuffer(gl, [t]));
    const bw = Math.max(16, rw >> 2), bh = Math.max(16, rh >> 2);
    this._bw = bw; this._bh = bh;
    const half = { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT, filter: gl.LINEAR };
    this.bloomA = createTexture(gl, bw, bh, half);
    this.bloomB = createTexture(gl, bw, bh, half);
    this.bloomAFb = createFramebuffer(gl, [this.bloomA]);
    this.bloomBFb = createFramebuffer(gl, [this.bloomB]);
    this.samples = 0;
  }

  _sceneSignature() {
    return JSON.stringify([
      this.primitives.map((p) => p.encode()), this.glass.id, this.dispersionScale, this.absorption, this.smooth,
      this.lightElevation, this.lightAzimuth, this.lightIntensity, this.lightColor, this.spot, this.region, this.floorTone,
    ]);
  }

  _uploadScene() {
    const enc = this.primitives.map((p) => p.encode());
    const arr = () => new Float32Array(MAX_PRIMS * 4);
    const U = { uPA: arr(), uPB: arr(), uPC: arr(), uPR0: arr(), uPR1: arr(), uPR2: arr(), uPBound: arr() };
    enc.forEach((e, i) => {
      U.uPA.set(e.A, i * 4);
      U.uPB.set(e.B, i * 4);
      U.uPC.set(e.C, i * 4);
      U.uPR0.set([...e.rot[0], e.type], i * 4);
      U.uPR1.set([...e.rot[1], 0], i * 4);
      U.uPR2.set([...e.rot[2], 0], i * 4);
      U.uPBound.set(e.bound, i * 4);
    });
    const table = new Float32Array(32);
    for (let i = 0; i < 32; i++) table[i] = this.effectiveIndex(380 + (340 * i) / 31);
    this._top = Math.max(1, ...enc.map((e) => e.bound[1] + e.bound[3])) + 0.5;
    for (const P of [this.programs.photon, this.programs.render]) {
      P.use();
      for (const [k, v] of Object.entries(U)) P.set(k, v);
      P.set('uPrimCount', enc.length);
      P.set('uSmooth', this.smooth);
      P.set('uNTable', table);
    }
  }

  _photonPass() {
    const gl = this.gl;
    const P = this.programs.photon;
    const C = this.causticResolution;
    P.use();
    gl.bindVertexArray(this.meshVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticFrameFb);
    gl.viewport(0, 0, C, C);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    P.set('uGridN', this.photonGrid);
    P.set('uRegion', this.region);
    P.set('uLightDir', this.lightDir);
    P.set('uTop', this._top);
    const K = this.wavelengthsPerFrame;
    for (let k = 0; k < K; k++) {
      // golden-ratio sequence: evenly covers the spectrum across frames
      const u = (0.5 + (this.causticFrames * K + k) * 0.6180339887) % 1;
      const nm = LAMBDA_MIN + (LAMBDA_MAX - LAMBDA_MIN) * u;
      const rgb = spectrumRGB(nm).map((v, i) => v / this._cwNorm[i] / K);
      P.set('uIor', this.effectiveIndex(nm));
      P.set('uColor', rgb);
      P.set('uJitter', [Math.random(), Math.random()]);
      gl.drawElements(gl.TRIANGLES, this.meshCount, gl.UNSIGNED_INT, 0);
    }
    gl.disable(gl.BLEND);

    const A = this.programs.accumulate;
    A.use();
    gl.bindVertexArray(this.emptyVao);
    const n = this.causticFrames;
    const blend = this.animated ? Math.max(1 / (n + 1), 0.3) : 1 / (n + 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticAccFb[1 - this._ccur]);
    A.texture('uPrev', this.causticAcc[this._ccur], 0);
    A.texture('uFrame', this.causticFrame, 1);
    A.set('uBlend', blend);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this._ccur = 1 - this._ccur;
    this.causticFrames++;
  }

  _renderPass() {
    const gl = this.gl;
    const P = this.programs.render;
    const cam = this.cameraBasis();
    P.use();
    gl.bindVertexArray(this.emptyVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.viewAccFb[1 - this._cur]);
    gl.viewport(0, 0, this._rw, this._rh);
    P.texture('uCaustic', this.causticAcc[this._ccur], 0);
    P.texture('uPrev', this.viewAcc[this._cur], 1);
    P.set('uCausticSize', [this.causticResolution, this.causticResolution]);
    P.set('uRegion', this.region);
    const n = this.samples;
    P.set('uBlend', this.animated ? Math.max(1 / (n + 1), 0.25) : 1 / (n + 1));
    P.set('uRes', [this._rw, this._rh]);
    P.set('uFrame', (this._frameNo = (this._frameNo ?? 0) + 1));
    P.set('uCamPos', cam.pos);
    P.set('uCamRight', cam.right);
    P.set('uCamUp', cam.up);
    P.set('uCamFwd', cam.fwd);
    P.set('uTanHalfFov', Math.tan((this.camera.fov * DEG) / 2));
    P.set('uAperture', this.aperture);
    P.set('uFocus', Math.max(0.1, this.camera.distance + this.focusOffset));
    P.set('uCWNorm', this._cwNorm);
    P.set('uLightDir', this.lightDir);
    P.set('uLightIntensity', this.lightIntensity);
    P.set('uLightColor', this.lightColor);
    P.set('uSpot', this.spot);
    P.set('uAbsorb', this.absorption);
    P.set('uFloorTone', this.floorTone);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this._cur = 1 - this._cur;
    this.samples++;
  }

  _post(time) {
    const gl = this.gl;
    gl.bindVertexArray(this.emptyVao);
    const hdr = this.viewAcc[this._cur];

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

