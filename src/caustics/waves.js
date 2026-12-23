import { Program, createTexture, createFramebuffer } from '../gl.js';

// ---------------------------------------------------------------------------
// Wave-optics light transport: no rays.
//
// Instead of tracing photons, the key light is treated as a wave and pushed
// through the scene in thin layers across its own direction, the split-step
// Fourier beam propagation that fibre-optics and electron-microscopy
// simulations use, extended here into a real-time light-transport engine:
//
//   * The field lives on planes perpendicular to the light, over the glass's
//     outline as the light sees it. It starts as 1 (the bare light) and two
//     wavelengths travel together in one RGBA texel (16-bit floats with
//     stochastic rounding by default, see store()).
//   * Each layer is crossed twice from one forward FFT: with air's and with
//     glass's exact angular-spectrum propagator (non-paraxial, any angle). Each
//     point then keeps the field of the medium the light crossed there, read
//     from the baked distance field. This is phase-shift-plus-interpolation from
//     seismic imaging; because glass differs from air by many radians per
//     layer, both fields are first brought to the phase of the glass fraction
//     actually crossed, so the cross-fade near a surface never cancels.
//   * The floor is tilted to the planes, so it is read as the planes sweep
//     through it: each floor point takes its intensity from the two planes on
//     either side of its depth (linear in depth). Past the last glass the wave
//     is in free space, and planes come straight from one spectrum.
//   * Refraction, focusing, dispersion, interference and diffraction all come
//     out of the wave equation; nothing is traced or modelled per effect.
//
// The wavelength is magnified (by default to 2.5 grid cells at 555 nm), so
// diffraction is visible at scene scale. The light's finite size (passes
// jitter its direction over its disc) washes fringes out as partial spatial
// coherence does. The 2D FFT does both axes in each pass (vector-radix Stockham;
// radix 2 x 2 by default, any power of two up to 8 x 8), and the propagators and
// the merge are folded into the last pass of each transform.
// ---------------------------------------------------------------------------

const sdfGLSL = /* glsl */ `
uniform highp sampler3D uSdfTex;
uniform highp usampler3D uMatTex;   // nearest primitive per voxel
uniform vec3 uSdfMin, uSdfMax, uSdfScale, uSdfOffset;
float sdCoarse(vec3 p) {
  vec3 c = clamp(p, uSdfMin, uSdfMax);
  float d = texture(uSdfTex, (c - uSdfMin) * uSdfScale + uSdfOffset).r;
  float o = length(p - c);
  return o > 0.0 ? max(o, d - o) : d;
}
int matAt(vec3 p) {
  vec3 c = clamp(p, uSdfMin, uSdfMax);
  ivec3 n = textureSize(uMatTex, 0);
  ivec3 i = clamp(ivec3((c - uSdfMin) * uSdfScale * vec3(n) + 0.5), ivec3(0), n - 1);
  return min(int(texelFetch(uMatTex, i, 0).r), 15);
}`;

const fullscreenVS = /* glsl */ `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// Shared by the FFT passes: one radix RX x RY stage of the 2D transform (both
// axes at once) and the angular-spectrum propagator. RX and RY are compiled in.
const fftGLSL = /* glsl */ `
uniform int uN;
uniform ivec2 uNs;         // span of this pass in each axis: the product of the radices so far
uniform float uSign;       // -1 forward, +1 inverse
uniform vec4 uPlane;       // plane rectangle: min u, min v, size u, size v
uniform vec2 uK0;          // wavenumbers of the two wavelengths in air (scene units)
uniform float uDist;       // propagator: distance along the light
const float TAU = 6.283185307179586;
vec2 cmul(vec2 a, vec2 b) { return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
vec4 cmul2(vec4 a, vec2 t) { return vec4(cmul(a.xy, t), cmul(a.zw, t)); }
// spatial frequency of spectrum texel j (natural order)
vec2 freq(ivec2 j) {
  vec2 f = vec2(j);
  f -= float(uN) * step(float(uN / 2), f);
  return TAU * f / uPlane.zw;
}
// Propagator over uDist in a medium of index n, relative to the bare light in air.
vec2 propagator(float k0, float n, vec2 kap) {
  float kz2 = n * n * k0 * k0 - dot(kap, kap);
  if (kz2 <= 0.0) return exp(-uDist * sqrt(-kz2)) * vec2(cos(uDist * k0), -sin(uDist * k0));
  // kz - k0, written to keep its precision when it is small
  float ph = uDist * ((n * n - 1.0) * k0 * k0 - dot(kap, kap)) / (sqrt(kz2) + k0);
  return vec2(cos(ph), sin(ph));
}
vec4 propagate2(vec4 v, vec2 n, vec2 kap) {
  return vec4(cmul(v.xy, propagator(uK0.x, n.x, kap)), cmul(v.zw, propagator(uK0.y, n.y, kap)));
}
// Output j of a Stockham stage (decimation in time): a direct RX x RY-point DFT of
// inputs N/R apart, each axis's twiddled sum done in turn. prop applies the air
// propagator to every input first (the first pass of a free-space plane).
vec4 stage(highp sampler2D s, ivec2 j, bool prop) {
  ivec2 R = ivec2(RX, RY), np = uNs / R, stride = uN / R;
  ivec2 e = (j / uNs) * np + j % np;
  vec2 th = uSign * TAU * vec2(j % uNs) / vec2(uNs);
  vec2 wx1 = vec2(cos(th.x), sin(th.x)), wy1 = vec2(cos(th.y), sin(th.y));
  vec4 acc = vec4(0.0);
  vec2 wy = vec2(1.0, 0.0);
  for (int my = 0; my < RY; my++) {
    vec4 row = vec4(0.0);
    vec2 wx = vec2(1.0, 0.0);
    for (int mx = 0; mx < RX; mx++) {
      ivec2 q = e + ivec2(mx, my) * stride;
      vec4 v = texelFetch(s, q, 0);
      if (prop) v = propagate2(v, vec2(1.0), freq(q));
      row += cmul2(v, wx);
      wx = cmul(wx, wx1);
    }
    acc += cmul2(row, wy);
    wy = cmul(wy, wy1);
  }
  return acc;
}
// Fields kept in 16-bit floats (HALF): a GPU that truncates toward zero when it
// writes them would shrink the field a little on every pass, and over a thousand
// passes in a row darken it. A random offset of up to one 16-bit step, away from
// zero, makes the GPU's own rounding round up with the right probability:
// stochastic rounding, unbiased on average. The offset is in [0, 1) steps for
// truncating GPUs and [-0.5, 0.5) for GPUs that round to nearest (uRoundOffset).
uniform uint uSeed;
uniform float uRoundOffset;
uint hashu(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x; }
vec4 store(vec4 v) {
#ifdef HALF
  uint h = hashu(uint(gl_FragCoord.x) + 4096u * uint(gl_FragCoord.y) + 16777216u * uSeed);
  vec4 r = vec4(uvec4(hashu(h), hashu(h ^ 0x9e3779b9u), hashu(h ^ 0x7f4a7c15u), hashu(h ^ 0x94d049bbu)) >> 8u) / 16777216.0;
  vec4 ulp = exp2(max(floor(log2(abs(v))), -14.0) - 10.0);
  v += sign(v) * (r + uRoundOffset) * ulp;
#endif
  return v;
}`;

// Forward FFT pass. Mode 1 (the last pass) also applies the two propagators:
// output 0 the field carried through air, output 1 through glass.
const waveForwardFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${fftGLSL}
uniform highp sampler2D uSrc;
uniform int uMode;
uniform vec2 uN1;          // refractive index of the glass at the two wavelengths
uniform float uScale;      // 1 / (RX RY): the forward transform is normalised as it goes
layout(location = 0) out vec4 oAir;
layout(location = 1) out vec4 oGlass;
void main() {
  ivec2 j = ivec2(gl_FragCoord.xy);
  vec4 v = stage(uSrc, j, false) * uScale;
  if (uMode == 1) {
    vec2 f = vec2(j);
    f -= float(uN) * step(float(uN / 2), f);
    // fade the top of the band (round, so the cut leaves no square ringing):
    // what the glass edges push past it would alias
    float taper = 1.0 - smoothstep(0.85, 1.0, length(f) / float(uN / 2));
    v *= taper;
    vec2 kap = freq(j);
    oAir = store(propagate2(v, vec2(1.0), kap));
    oGlass = store(propagate2(v, uN1, kap));
  } else {
    oAir = store(v);
    oGlass = oAir;
  }
}`;

// Inverse FFT pass. Mode 0: both fields. Mode 2 (last pass of a glass layer):
// merge them per point by the glass the light crossed there, with absorption,
// surface losses and an absorbing border. Mode 3: the air field alone, and
// mode 4 the same with the air propagator applied to what it reads (the first
// pass of a free-space plane, made straight from the last glass plane's spectrum).
const waveInverseFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${fftGLSL}
${sdfGLSL}
uniform highp sampler2D uSrcA;
uniform highp sampler2D uSrcG;
uniform highp sampler2D uPrev;   // the field at the start of the layer (merge pass)
uniform vec2 uIor;         // the glass's index at the two wavelengths
uniform float uDx;         // grid spacing, scene units
uniform int uMode;
uniform vec3 uDir, uE1, uE2;   // the light and the plane's axes
uniform float uW;          // depth (along the light) of the plane being written
uniform vec2 uAbsorb;      // amplitude kept by light crossing the whole layer in clear glass
uniform vec2 uMatAbs[16];  // each primitive's tint: extra absorption coefficient at the two wavelengths
uniform vec2 uDPhi;        // extra phase the bare light gains crossing the whole layer in glass
uniform float uOccW;       // width of the glass edge ramp
uniform float uEdge;       // width of the absorbing border, texels
layout(location = 0) out vec4 oA;
layout(location = 1) out vec4 oG;

float occ(vec3 p) { return clamp(0.5 - sdCoarse(p) / uOccW, 0.0, 1.0); }
// Amplitude a surface passes, for light along d (unit) meeting a surface of unit
// normal nrm, going from index n1 into n2 (unpolarised Fresnel). 0 past the
// critical angle: that light is totally reflected, which the wave can't follow.
float fresnelT(vec3 d, vec3 nrm, float n1, float n2) {
  float ci = min(abs(dot(d, nrm)), 1.0);
  float st2 = (n1 / n2) * (n1 / n2) * (1.0 - ci * ci);
  if (st2 >= 1.0) return 0.0;
  float ct = sqrt(1.0 - st2);
  float rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct), rp = (n2 * ci - n1 * ct) / (n2 * ci + n1 * ct);
  return sqrt(max(1.0 - 0.5 * (rs * rs + rp * rp), 0.0));
}
// Local direction of the light in a medium of index m, from the phase gradient
// kt of the field (relative to the bare light) along the plane's axes.
vec3 localDir(vec2 kt, float k0, float m) {
  float k = m * k0;
  return (kt.x * uE1 + kt.y * uE2 + sqrt(max(k * k - dot(kt, kt), 0.0)) * uDir) / k;
}
vec2 cconj(vec2 a) { return vec2(a.x, -a.y); }
// Amplitudes passed going into and out of the glass at one wavelength, from the
// field c at this point and its neighbours (x and y, plus and minus) a grid step du away.
vec2 surfaceT(vec2 c, vec2 xp, vec2 xm, vec2 yp, vec2 ym, float k0, float n, vec3 nrm, vec2 du) {
  vec2 gx = cmul(xp, cconj(c)) + cmul(c, cconj(xm));
  vec2 gy = cmul(yp, cconj(c)) + cmul(c, cconj(ym));
  vec2 kt = vec2(atan(gx.y, gx.x) / du.x, atan(gy.y, gy.x) / du.y);
  // kept above 0: pow(0, 0) is undefined in GLSL, and one NaN would spread through the whole FFT
  return max(vec2(fresnelT(localDir(kt, k0, 1.0), nrm, 1.0, n), fresnelT(localDir(kt, k0, n), nrm, n, 1.0)), vec2(1e-4));
}
// Integral of the occupancy clamp(0.5 - s/W, 0, 1) over distances above s.
float rightArea(float s) {
  float h = 0.5 * uOccW;
  return s >= h ? 0.0 : s <= -h ? -s : (h - s) * (h - s) / (2.0 * uOccW);
}
void main() {
  ivec2 j = ivec2(gl_FragCoord.xy);
  if (uMode >= 3) {
    oA = store(stage(uSrcA, j, uMode == 4));
    oG = oA;
    return;
  }
  vec4 a = stage(uSrcA, j, false);
  if (uMode != 2) { oA = store(a); oG = store(stage(uSrcG, j, false)); return; }
  vec2 uv = uPlane.xy + (vec2(j) + 0.5) / float(uN) * uPlane.zw;
  vec3 p = uv.x * uE1 + uv.y * uE2 + uW * uDir;
  vec3 back = -uDir * uDist;                     // up the light, across the layer
  // Glass fraction f of the light's path across the layer: the soft occupancy
  // integrated exactly between samples of the distance (linear in between), so
  // f and the phase it sets change smoothly across a sloping face instead of in
  // steps. Also the surfaces entered and left across the layer (prev is the
  // sample nearer the end, so prev - o > 0 where the light goes into glass).
  float sPrev = sdCoarse(p), prev = occ(p), f = 0.0, enter = 0.0, leave = 0.0;
  for (int i = 1; i <= 4; i++) {
    float s = sdCoarse(p + back * (float(i) * 0.25));
    float o = clamp(0.5 - s / uOccW, 0.0, 1.0);
    f += 0.25 * (abs(s - sPrev) > 1e-5 * uOccW ? (rightArea(sPrev) - rightArea(s)) / (s - sPrev) : 0.5 * (o + prev));
    enter += max(prev - o, 0.0);
    leave += max(o - prev, 0.0);
    sPrev = s; prev = o;
  }
  // Surface losses by the angle the light meets the surface at. The light's local
  // direction is read off the phase gradient of the field entering the layer (a
  // wave quantity: no ray is traced), the surface's normal off the distance field.
  vec2 tEnter = vec2(1.0), tLeave = vec2(1.0);
  if (enter + leave > 0.0) {
    vec3 h = vec3(uDx, 0.0, 0.0);
    vec3 nrm = normalize(vec3(sdCoarse(p + h.xyy) - sdCoarse(p - h.xyy), sdCoarse(p + h.yxy) - sdCoarse(p - h.yxy),
                              sdCoarse(p + h.yyx) - sdCoarse(p - h.yyx)) + 1e-9);
    ivec2 lo = ivec2(0), hi = ivec2(uN - 1);
    vec4 c = texelFetch(uPrev, j, 0);
    vec4 xp = texelFetch(uPrev, clamp(j + ivec2(1, 0), lo, hi), 0), xm = texelFetch(uPrev, clamp(j - ivec2(1, 0), lo, hi), 0);
    vec4 yp = texelFetch(uPrev, clamp(j + ivec2(0, 1), lo, hi), 0), ym = texelFetch(uPrev, clamp(j - ivec2(0, 1), lo, hi), 0);
    vec2 du = uPlane.zw / float(uN);
    vec2 t1 = surfaceT(c.xy, xp.xy, xm.xy, yp.xy, ym.xy, uK0.x, uIor.x, nrm, du);
    vec2 t2 = surfaceT(c.zw, xp.zw, xm.zw, yp.zw, ym.zw, uK0.y, uIor.y, nrm, du);
    tEnter = vec2(t1.x, t2.x);
    tLeave = vec2(t1.y, t2.y);
  }
  // Near a surface the light crossed glass for part of the layer: the two fields
  // differ by up to uDPhi (many radians), so mixing them directly would cancel.
  // Each is first brought to the phase of a fraction f of glass, then they are
  // cross-faded.
  float w = smoothstep(0.25, 0.75, f);
  vec2 pa = f * uDPhi, pg = (f - 1.0) * uDPhi;
  vec4 v = vec4(cmul(a.xy, vec2(cos(pa.x), sin(pa.x))), cmul(a.zw, vec2(cos(pa.y), sin(pa.y))));
  if (w > 0.0) {
    vec4 g = stage(uSrcG, j, false);
    g = vec4(cmul(g.xy, vec2(cos(pg.x), sin(pg.x))), cmul(g.zw, vec2(cos(pg.y), sin(pg.y))));
    v = mix(v, g, w);
  }
  // tinted glass: the primitive's own absorption over the glass part of the layer
  vec2 tint = f > 0.0 ? exp(-0.5 * uMatAbs[matAt(p)] * uDist * f) : vec2(1.0);
  v *= (pow(uAbsorb, vec2(f)) * pow(tEnter, vec2(enter)) * pow(tLeave, vec2(leave)) * tint).xxyy;
  // absorbing border: scattered light that reaches the edge leaves instead of wrapping around
  vec2 d = min(vec2(j), vec2(uN - 1) - vec2(j));
  float edge = smoothstep(0.0, uEdge, min(d.x, d.y));
  const vec4 one = vec4(1.0, 0.0, 1.0, 0.0);
  oA = store(one + (v - one) * edge);
  oG = oA;
}`;

// Floor sweep: adds one plane's share of the floor's light. A floor point takes
// its intensity from the planes on either side of its depth, linearly; points
// before the first plane or past the last take it from that plane. Coloured by
// the two wavelengths; light whose intensity is the same at both is written
// white, so undispersed light carries no colour noise.
const waveSweepFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uSrc;
uniform int uN;
uniform vec4 uPlane;
uniform vec3 uDir, uE1, uE2;
uniform vec4 uFloor;       // floor region of the map: min x, min z, size x, size z
uniform vec2 uOutSize;
uniform vec3 uWs;          // depths of the previous, this and the next plane (+-1e9 at the ends)
uniform vec3 uW1, uW2;     // colour weights of the two wavelengths
out vec4 o;
vec2 I(ivec2 j) {
  vec4 v = texelFetch(uSrc, clamp(j, ivec2(0), ivec2(uN - 1)), 0);
  return vec2(dot(v.xy, v.xy), dot(v.zw, v.zw));
}
void main() {
  vec2 xz = uFloor.xy + gl_FragCoord.xy / uOutSize * uFloor.zw;
  vec3 P = vec3(xz.x, 0.0, xz.y);
  float w = dot(P, uDir);
  float k = w <= uWs.y ? (w - uWs.x) / (uWs.y - uWs.x) : (uWs.z - w) / (uWs.z - uWs.y);
  k = clamp(k, 0.0, 1.0);
  if (k <= 0.0) discard;
  vec2 uv = (vec2(dot(P, uE1), dot(P, uE2)) - uPlane.xy) / uPlane.zw;
  vec2 v = vec2(1.0);                            // outside the field: the bare light
  if (all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)))) {
    vec2 p = uv * float(uN) - 0.5;
    ivec2 i = ivec2(floor(p));
    vec2 f = fract(p);
    v = mix(mix(I(i), I(i + ivec2(1, 0)), f.x), mix(I(i + ivec2(0, 1)), I(i + ivec2(1, 1)), f.x), f.y);
    v = min(v, vec2(250.0));
  }
  vec3 c = 0.5 * (v.x * uW1 + v.y * uW2) + (1.0 - 0.5 * (uW1 + uW2)) * min(v.x, v.y);
  o = vec4(c * k, 1.0);
}`;

/** Axes of the planes across a light direction: e1 horizontal, e2 completing the frame. */
export function lightFrame(dir) {
  let e1 = [-dir[2], 0, dir[0]];
  const l = Math.hypot(e1[0], e1[2]);
  e1 = l < 1e-4 ? [1, 0, 0] : [e1[0] / l, 0, e1[2] / l];
  const e2 = [e1[1] * dir[2] - e1[2] * dir[1], e1[2] * dir[0] - e1[0] * dir[2], e1[0] * dir[1] - e1[1] * dir[0]];
  return { e1, e2 };
}

/**
 * How the GPU rounds a value written to a 16-bit float target: 'zero' (truncates),
 * 'nearest', or null if it can't be told (then the fields stay 32-bit).
 */
let roundingCache = new WeakMap();
function halfRounding(gl) {
  if (roundingCache.has(gl)) return roundingCache.get(gl);
  const vs = `#version 300 es
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
  const fs = `#version 300 es
precision highp float;
uniform vec4 uV;
out vec4 o;
void main() { o = uV; }`;
  let result = null;
  const t = createTexture(gl, 1, 1, { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT });
  const fb = createFramebuffer(gl, [t]);
  let P = null, vao = null;
  try {
    P = new Program(gl, vs, fs);
    vao = gl.createVertexArray();
    const u = 2 ** -10;                          // one 16-bit step at 1
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, 1, 1);
    gl.bindVertexArray(vao);
    P.use();
    P.set('uV', [1 + 0.7 * u, 1 + 0.3 * u, -(1 + 0.7 * u), 2 + 1.4 * u]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const b = new Float32Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, b);
    const steps = [b[0] - 1, b[1] - 1, -b[2] - 1, (b[3] - 2) / 2].map((d) => Math.round(d / u));
    if (steps.every((s, i) => s === [0, 0, 0, 0][i])) result = 'zero';
    else if (steps.every((s, i) => s === [1, 0, 1, 1][i])) result = 'nearest';
  } catch (e) {
    result = null;
  } finally {
    if (P) gl.deleteProgram(P.program);
    if (vao) gl.deleteVertexArray(vao);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(t);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    while (gl.getError() !== gl.NO_ERROR);
  }
  roundingCache.set(gl, result);
  return result;
}

/**
 * Radices of the FFT's passes for an N-point axis: as even as possible, each at
 * most 2^maxBits (512 = 8 x 8 x 8, 1024 = 8 x 8 x 4 x 4 with maxBits 3).
 */
export function fftPlan(N, maxBits) {
  const L = Math.round(Math.log2(N)), n = Math.ceil(L / maxBits);
  return Array.from({ length: n }, (_, i) => 1 << (Math.floor(L / n) + (i < L % n ? 1 : 0)));
}

/**
 * Computes caustic maps by wave propagation. Driven by CausticRenderer: the
 * generator from propagate() issues one GPU pass per step, so a propagation is
 * spread over frames like the photon passes.
 */
export class WaveOptics {
  /**
   * half: keep the fields in 16-bit floats, which halves the memory traffic of the
   * FFT passes (the limit on their speed). Used only where the GPU's rounding of
   * 16-bit writes could be identified (see store() in the shaders).
   */
  constructor(gl, N, half = false) {
    this.gl = gl;
    this.N = N;
    this.L = Math.round(Math.log2(N));
    if (1 << this.L !== N) throw new Error('lightjs: waveGrid must be a power of two');
    this._programs = new Map();
    // largest radix per axis and pass, 2^radixBits. The passes are limited by memory
    // traffic, and wider radices read more per output: on an Apple M6, radix 2 is
    // fastest (a 512 grid: radix 4 is 10% slower, radix 8 twice as slow).
    this.radixBits = 1;
    this.sweep = new Program(gl, fullscreenVS, waveSweepFS);
    // the field (ping-pong) and the two carried fields, air and glass (ping-pong)
    // and a copy of the field at the start of each layer (ping-pong), for the light's local direction
    const rounding = half ? halfRounding(gl) : null;
    this.half = rounding !== null;
    this._roundOffset = rounding === 'nearest' ? -0.5 : 0;
    const fmt = half ? { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT } : {};
    this.tex = [0, 1, 2, 3, 4, 5, 6, 7].map(() => createTexture(gl, N, N, fmt));
    this.single = [createFramebuffer(gl, [this.tex[0]]), createFramebuffer(gl, [this.tex[1]])];
    this.dual = [createFramebuffer(gl, [this.tex[2], this.tex[3]]), createFramebuffer(gl, [this.tex[4], this.tex[5]])];
    // the merge writes the field and its copy: merge[field buffer][copy buffer]
    this.merge = [0, 1].map((s) => [0, 1].map((k) => createFramebuffer(gl, [this.tex[s], this.tex[6 + k]])));
    this.vao = gl.createVertexArray();
  }

  /** The forward or inverse stage program for radix rx x ry (compiled on first use). */
  _stage(kind, rx, ry) {
    const key = `${kind}${rx}x${ry}`;
    let P = this._programs.get(key);
    if (!P) {
      const defs = `\n#define RX ${rx}\n#define RY ${ry}${this.half ? '\n#define HALF' : ''}`;
      const src = (kind === 'f' ? waveForwardFS : waveInverseFS).replace('precision highp int;', `precision highp int;${defs}`);
      P = new Program(this.gl, fullscreenVS, src);
      this._programs.set(key, P);
    }
    return P;
  }

  destroy() {
    const gl = this.gl;
    this._programs.forEach((P) => gl.deleteProgram(P.program));
    this.tex.forEach((t) => gl.deleteTexture(t));
    [...this.single, ...this.dual, ...this.merge.flat()].forEach((f) => gl.deleteFramebuffer(f));
  }

  /**
   * Generator of one propagation: yields after every GPU pass and finishes with
   * the floor's caustic map in `out` (a framebuffer of outSize).
   *   p = { dir, plane: [u0, v0, su, sv], wStart, layers (glass layer thicknesses),
   *         free (depths of the free-space planes after them), floor: [x0, z0, sx, sz],
   *         lambda: [l1, l2] scene units, n: [n1, n2], absorb: [a1, a2], matAbs (16 x [t1, t2]: each
 *         primitive's tint at the two wavelengths), w1, w2, out, outSize,
   *         sdf: () => the current distance texture and its uniforms (re-baked while animated) }
   */
  *propagate(p) {
    const gl = this.gl, N = this.N, S = this.sweep;
    const radices = fftPlan(N, this.radixBits), last = radices.length - 1;
    const spans = radices.map((_, s) => radices.slice(0, s + 1).reduce((a, r) => a * r, 1));
    const { e1, e2 } = lightFrame(p.dir);
    const k0 = p.lambda.map((l) => (2 * Math.PI) / l);
    // the glass edge ramp: wide enough that the phase step one layer of glass
    // makes across it stays under 0.8 of the grid's frequency limit
    const dx = Math.max(p.plane[2], p.plane[3]) / N;
    const thick = Math.max(...p.layers);
    const occW = Math.max(1.5 * dx, (Math.max(...k0.map((k, i) => k * (p.n[i] - 1))) * thick * dx) / (0.8 * Math.PI));
    // depths of every plane written, for the floor sweep
    const ws = [];
    let w = p.wStart;
    for (const t of p.layers) ws.push((w += t));
    ws.push(...p.free);

    const target = (fb, view = N) => { gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.viewport(0, 0, view, view); };
    const common = (P) => {
      gl.bindVertexArray(this.vao);
      P.use();
      P.set('uN', N); P.set('uPlane', p.plane); P.set('uK0', k0);
      P.set('uSeed', (this._seed = ((this._seed ?? 0) + 1) % 251));
      P.set('uRoundOffset', this._roundOffset);
    };
    const sweep = (tex, i) => {
      common(S);
      S.texture('uSrc', tex, 0);
      S.set('uDir', p.dir); S.set('uE1', e1); S.set('uE2', e2);
      S.set('uFloor', p.floor); S.set('uOutSize', [p.outSize, p.outSize]);
      S.set('uWs', [i > 0 ? ws[i - 1] : -1e9, ws[i], i < ws.length - 1 ? ws[i + 1] : 1e9]);
      S.set('uW1', p.w1); S.set('uW2', p.w2);
      target(p.out, p.outSize);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
    };

    target(p.out, p.outSize);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    // before the glass the field is the bare light: 1 at both wavelengths
    target(this.single[0]);
    gl.clearBufferfv(gl.COLOR, 0, [1, 0, 1, 0]);
    target(this.merge[1][0]);
    gl.clearBufferfv(gl.COLOR, 1, [1, 0, 1, 0]);
    let src = this.tex[0], si = 1, di = 0, ki = 0;
    const self = this;
    function* forward(dist) {
      for (let s = 0; s <= last; s++) {
        const F = self._stage('f', radices[s], radices[s]);
        common(F);
        F.set('uNs', [spans[s], spans[s]]); F.set('uScale', 1 / (radices[s] * radices[s])); F.set('uSign', -1); F.set('uMode', s === last ? 1 : 0); F.set('uN1', p.n); F.set('uDist', dist);
        F.texture('uSrc', src, 0);
        if (s < last) { target(self.single[si]); src = self.tex[si]; si = 1 - si; } else target(self.dual[di]);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        yield;
      }
    }

    for (let i = 0; i < p.layers.length; i++) {
      const dist = p.layers[i];
      yield* forward(dist);
      let a = this.tex[2 + 2 * di], g = this.tex[3 + 2 * di];
      di = 1 - di;
      const absorb = p.absorb.map((al) => Math.exp(-0.5 * al * dist));
      for (let s = 0; s <= last; s++) {
        const I = this._stage('i', radices[s], radices[s]);
        common(I);
        I.set('uNs', [spans[s], spans[s]]); I.set('uSign', 1); I.set('uMode', s === last ? 2 : 0); I.set('uDist', dist);
        I.texture('uSrcA', a, 0);
        I.texture('uSrcG', g, 1);
        // bound on every pass: a sampler3D left on unit 0 would clash with uSrcA's 2D texture
        I.texture('uSdfTex', p.sdf().tex, 3, gl.TEXTURE_3D);
        I.texture('uMatTex', p.sdf().matTex, 5, gl.TEXTURE_3D);
        I.texture('uPrev', this.tex[6 + ki], 2);
        if (s === last) {
          { const sd = p.sdf(); for (const k of ['uSdfMin', 'uSdfMax', 'uSdfScale', 'uSdfOffset']) I.set(k, sd[k]); }
          I.set('uDir', p.dir); I.set('uE1', e1); I.set('uE2', e2); I.set('uW', ws[i]);
          I.set('uAbsorb', absorb); I.set('uMatAbs', p.matAbs ?? new Float32Array(32)); I.set('uIor', p.n); I.set('uDx', dx); I.set('uOccW', occW); I.set('uEdge', Math.max(4, N / 24));
          I.set('uDPhi', k0.map((k, c) => k * (p.n[c] - 1) * dist));
          target(this.merge[si][1 - ki]); src = this.tex[si]; si = 1 - si; ki = 1 - ki;
        } else {
          target(this.dual[di]); a = this.tex[2 + 2 * di]; g = this.tex[3 + 2 * di]; di = 1 - di;
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        yield;
      }
      sweep(src, i);
      yield;
    }

    if (!p.free.length) return;
    // free space after the glass: one spectrum, then each plane straight from it
    yield* forward(0);
    // kept for every free plane; their transforms ping-pong in the single-field buffers
    const spectrum = this.tex[2 + 2 * di];
    const wLast = ws[p.layers.length - 1];
    for (let f = 0; f < p.free.length; f++) {
      let a = spectrum;
      for (let s = 0; s <= last; s++) {
        const I = this._stage('i', radices[s], radices[s]);
        common(I);
        I.set('uNs', [spans[s], spans[s]]); I.set('uSign', 1); I.set('uMode', s === 0 ? 4 : 3); I.set('uDist', p.free[f] - wLast);
        I.texture('uSrcA', a, 0);
        I.texture('uSrcG', a, 1);
        I.texture('uSdfTex', p.sdf().tex, 3, gl.TEXTURE_3D);
        I.texture('uMatTex', p.sdf().matTex, 5, gl.TEXTURE_3D);
        target(this.single[si]); a = src = this.tex[si]; si = 1 - si;
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        yield;
      }
      sweep(src, p.layers.length + f);
      yield;
    }
  }
}
