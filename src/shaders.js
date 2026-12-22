// GLSL ES 3.0 sources for the solver.
//
// Units inside the shaders: one cell = 1, one time step = 1. The Courant
// number C = c*dt/dx is the vacuum speed of light in cells per step.
// Each RGBA texel carries 4 independent wavelength channels.

export const MAX_SHAPES = 64;
export const MAX_MATERIALS = 16;
export const MAX_SOURCES = 8;
export const VERT_TEX_WIDTH = 1024;

export const fullscreenVS = /* glsl */ `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// ---------------------------------------------------------------------------
// Material pass: rasterises the scene (signed distance fields, anti-aliased
// by area coverage) into a per-cell update coefficient for each wavelength.
// The coefficient is chosen so the discrete scheme has the exact physical
// phase velocity for that wavelength (numerical-dispersion correction).
// ---------------------------------------------------------------------------
export const materialFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

#define MAX_SHAPES ${MAX_SHAPES}
#define MAX_MATERIALS ${MAX_MATERIALS}
#define VERT_W ${VERT_TEX_WIDTH}

layout(location = 0) out vec4 oCoef;
layout(location = 1) out vec4 oAux;

uniform int uShapeCount;
uniform vec4 uShapeA[MAX_SHAPES];   // type, material, p0, p1
uniform vec4 uShapeB[MAX_SHAPES];   // p2, p3, p4, p5
uniform vec4 uMatEps[MAX_MATERIALS];  // permittivity (n^2) per channel
uniform vec4 uMatAux[MAX_MATERIALS];  // loss/step, conductor, display index-1, -
uniform vec4 uBgEps;
uniform vec4 uBgAux;
uniform vec4 uOmega;      // angular frequency per step, per channel
uniform float uCourant;
uniform sampler2D uVerts; // polygon vertices in cell coordinates

vec2 vtx(int i) {
  return texelFetch(uVerts, ivec2(i % VERT_W, i / VERT_W), 0).xy;
}

float sdPolygon(vec2 p, int start, int count) {
  vec2 vj = vtx(start + count - 1);
  float d = 1e20;
  float s = 1.0;
  for (int i = 0; i < count; i++) {
    vec2 vi = vtx(start + i);
    vec2 e = vj - vi;
    vec2 w = p - vi;
    vec2 b = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
    d = min(d, dot(b, b));
    bvec3 c = bvec3(p.y >= vi.y, p.y < vj.y, e.x * w.y > e.y * w.x);
    if (all(c) || all(not(c))) s = -s;
    vj = vi;
  }
  return s * sqrt(d);
}

float shapeSDF(int i, vec2 p) {
  vec4 a = uShapeA[i];
  vec4 b = uShapeB[i];
  int type = int(a.x + 0.5);
  if (type == 0) {                       // circle: centre a.zw, radius b.x
    return length(p - a.zw) - b.x;
  } else if (type == 1) {                // box: centre a.zw, half size b.xy, rotation b.zw
    vec2 q = p - a.zw;
    q = vec2(b.z * q.x + b.w * q.y, -b.w * q.x + b.z * q.y);
    vec2 d = abs(q) - b.xy;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  } else {                               // polygon: vertices [a.z, a.z + a.w), bbox b
    if (p.x < b.x - 2.0 || p.y < b.y - 2.0 || p.x > b.z + 2.0 || p.y > b.w + 2.0) return 1e6;
    return sdPolygon(p, int(a.z + 0.5), int(a.w + 0.5));
  }
}

void main() {
  vec2 p = gl_FragCoord.xy;
  vec4 eps = uBgEps;
  vec4 aux = uBgAux;
  for (int i = 0; i < MAX_SHAPES; i++) {
    if (i >= uShapeCount) break;
    float cov = clamp(0.5 - shapeSDF(i, p), 0.0, 1.0);
    if (cov <= 0.0) continue;
    int m = int(uShapeA[i].y + 0.5);
    eps = mix(eps, uMatEps[m], cov);
    aux = mix(aux, uMatAux[m], cov);
  }

  // Exact phase velocity along the grid axes for the leapfrog / 4th-order scheme:
  //   4 sin^2(w/2) = coef * K(k),  K(k) = (30 - 32 cos k + 2 cos 2k) / 12,  k = n w / C
  vec4 n = sqrt(max(eps, vec4(1e-4)));
  vec4 k = min(n * uOmega / uCourant, vec4(3.0));
  vec4 K = (30.0 - 32.0 * cos(k) + 2.0 * cos(2.0 * k)) / 12.0;
  vec4 s = sin(0.5 * uOmega);
  vec4 exact = 4.0 * s * s / max(K, vec4(1e-12));
  vec4 naive = uCourant * uCourant / max(eps, vec4(1e-4));
  oCoef = mix(naive, exact, step(vec4(1e-6), uOmega));
  oAux = aux;
}`;

// ---------------------------------------------------------------------------
// Time step: second-order wave equation (exact for TM / E_z polarisation in
// 2D), 4th-order Laplacian, leapfrog in time, perfectly matched layer, soft
// directional sources and an exponential running average of intensity.
// ---------------------------------------------------------------------------
export const stepFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

#define MAX_SOURCES ${MAX_SOURCES}

layout(location = 0) out vec4 oNext;
layout(location = 1) out vec4 oInt;
layout(location = 2) out vec4 oPsx;
layout(location = 3) out vec4 oPsy;

uniform sampler2D uCurr;
uniform sampler2D uPrev;
uniform sampler2D uCoef;
uniform sampler2D uAux;
uniform sampler2D uInt;
uniform sampler2D uPsx;       // PML auxiliary field, x component (stored at i + 1/2)
uniform sampler2D uPsy;       // PML auxiliary field, y component (stored at j + 1/2)
uniform vec2 uSize;
uniform float uStep;          // time in steps (for envelopes only)
uniform vec4 uPhase;          // (omega * t) mod 2pi, computed in double precision on the CPU
uniform vec4 uOmega;
uniform vec4 uLambda;         // wavelength in cells (vacuum)
uniform vec4 uAmp;            // spectral weight per channel
uniform float uCourant;
uniform float uPmlWidth;      // cells
uniform float uPmlMax;        // peak PML damping per step
uniform float uIntAlpha;
uniform int uSrcCount;
uniform vec4 uSrcA[MAX_SOURCES];  // type (0 line, 1 point), cx, cy, angle (rad)
uniform vec4 uSrcB[MAX_SOURCES];  // half length, waist (0 = flat), amplitude, directional
uniform vec4 uSrcC[MAX_SOURCES];  // mode (0 cw, 1 pulse), t0, tau, phase offset

const float TAU = 6.283185307179586;

vec4 fetch(ivec2 p) {
  return texelFetch(uCurr, clamp(p, ivec2(0), ivec2(uSize) - 1), 0);
}

vec4 fetchT(sampler2D t, ivec2 p) {
  return texelFetch(t, clamp(p, ivec2(0), ivec2(uSize) - 1), 0);
}

// PML damping profile (quadratic grading) at coordinate x along an axis of length n.
float zeta(float x, float n) {
  float d = min(x, n - x);
  float s = clamp((uPmlWidth - d) / uPmlWidth, 0.0, 1.0);
  return uPmlMax * s * s;
}

// d/dt [ env(t) * sin(phase(t)) ], per channel.
vec4 drive(int i, float t, vec4 phase) {
  vec4 c = uSrcC[i];
  vec4 env, denv;
  if (c.x < 0.5) {
    vec4 ramp = max(3.0 * uLambda / uCourant, vec4(1.0));  // three periods (unused channels: λ = 0)
    vec4 x = clamp(vec4(t) / ramp, 0.0, 1.0);
    env = x * x * (3.0 - 2.0 * x);
    denv = 6.0 * x * (1.0 - x) / ramp;
  } else {
    float u = (t - c.y) / c.z;
    float g = exp(-u * u);
    env = vec4(g);
    denv = vec4(-2.0 * u / c.z * g);
  }
  return denv * sin(phase) + env * uOmega * cos(phase);
}

float gauss1(float d) { return exp(-d * d / 0.72) * 0.4702; } // sigma 0.6, unit area

vec4 sources(vec2 p) {
  vec4 total = vec4(0.0);
  for (int i = 0; i < MAX_SOURCES; i++) {
    if (i >= uSrcCount) break;
    vec4 a = uSrcA[i];
    vec4 b = uSrcB[i];
    vec4 c = uSrcC[i];
    vec4 phase = uPhase + c.w;
    vec2 q = p - a.yz;
    if (a.x < 0.5) {
      // Line source perpendicular to the propagation direction.
      vec2 dir = vec2(cos(a.w), sin(a.w));
      float along = dot(q, vec2(-dir.y, dir.x));
      float across = dot(q, dir);
      float h = b.x;
      float maxL = max(max(uLambda.x, uLambda.y), max(uLambda.z, uLambda.w));
      if (across > 3.0 || across < -(3.0 + 0.25 * maxL) || abs(along) > h + 2.0) continue;
      float taper = min(0.25 * h, 24.0);
      float prof = (b.y > 0.0) ? exp(-(along * along) / (b.y * b.y)) : 1.0;
      prof *= smoothstep(h, h - taper, abs(along));
      float A = 2.0 * uCourant * b.z * prof;
      if (b.w > 0.5) {
        // Huygens pair: a second line lambda/4 behind, a quarter period ahead,
        // cancels the backward wave so the source radiates one way only.
        vec4 off = 0.25 * uLambda;
        vec4 w1 = vec4(gauss1(across));
        vec4 w2 = vec4(gauss1(across + off.x), gauss1(across + off.y), gauss1(across + off.z), gauss1(across + off.w));
        total += 0.5 * A * uAmp * (w1 * drive(i, uStep, phase));
        vec4 t2 = vec4(uStep) + off / uCourant;
        // evaluate the shifted drive channel-wise (envelope uses its own time)
        vec4 d2;
        d2.x = drive(i, t2.x, phase + TAU * 0.25).x;
        d2.y = drive(i, t2.y, phase + TAU * 0.25).y;
        d2.z = drive(i, t2.z, phase + TAU * 0.25).z;
        d2.w = drive(i, t2.w, phase + TAU * 0.25).w;
        total += 0.5 * A * uAmp * (w2 * d2);
      } else {
        total += A * uAmp * gauss1(across) * drive(i, uStep, phase);
      }
    } else {
      float r2 = dot(q, q);
      if (r2 > 9.0) continue;
      float w = exp(-r2 / 0.98) * 0.3248;               // sigma 0.7, unit area in 2D
      total += 2.0 * uCourant * b.z * w * uAmp * uLambda * drive(i, uStep, phase);
    }
  }
  return total;
}

void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec4 c = fetch(ip);
  vec4 lap = (16.0 * (fetch(ip + ivec2(-1, 0)) + fetch(ip + ivec2(1, 0)) +
                      fetch(ip + ivec2(0, -1)) + fetch(ip + ivec2(0, 1)))
            - (fetch(ip + ivec2(-2, 0)) + fetch(ip + ivec2(2, 0)) +
               fetch(ip + ivec2(0, -2)) + fetch(ip + ivec2(0, 2)))
            - 60.0 * c) / 12.0;

  vec4 coef = texelFetch(uCoef, ip, 0);
  vec4 aux = texelFetch(uAux, ip, 0);
  vec4 prev = texelFetch(uPrev, ip, 0);

  // Perfectly matched layer (Grote & Sim 2010 formulation for the scalar
  // wave equation):
  //   u_tt + (z1 + z2) u_t + z1 z2 u = div(c^2 grad u) + div(psi)
  //   psi_t = -diag(z1, z2) psi + c^2 diag(z2 - z1, z1 - z2) grad u
  // psi lives on a staggered grid and is only non-zero inside the layer.
  vec2 p = gl_FragCoord.xy;
  float z1 = zeta(p.x, uSize.x);
  float z2 = zeta(p.y, uSize.y);
  vec4 divPsi = vec4(0.0);
  vec4 psxN = vec4(0.0), psyN = vec4(0.0);
  float edgeDist = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y));
  if (edgeDist < uPmlWidth + 2.0) {
    vec4 psx = texelFetch(uPsx, ip, 0);
    vec4 psy = texelFetch(uPsy, ip, 0);
    divPsi = (psx - fetchT(uPsx, ip - ivec2(1, 0))) + (psy - fetchT(uPsy, ip - ivec2(0, 1)));
    float z1h = zeta(p.x + 0.5, uSize.x);
    float z2h = zeta(p.y + 0.5, uSize.y);
    vec4 cx = 0.5 * (coef + fetchT(uCoef, ip + ivec2(1, 0)));
    vec4 cy = 0.5 * (coef + fetchT(uCoef, ip + ivec2(0, 1)));
    psxN = (psx * (1.0 - 0.5 * z1h) + cx * (z2 - z1h) * (fetch(ip + ivec2(1, 0)) - c)) / (1.0 + 0.5 * z1h);
    psyN = (psy * (1.0 - 0.5 * z2h) + cy * (z1 - z2h) * (fetch(ip + ivec2(0, 1)) - c)) / (1.0 + 0.5 * z2h);
  }

  float s = 0.5 * (aux.x + z1 + z2);
  vec4 next = (2.0 * c - (1.0 - s) * prev - z1 * z2 * c + coef * lap + divPsi) / (1.0 + s);
  next += sources(p);
  next *= (1.0 - aux.y);   // perfect conductor (opaque metal)

  // Ripple-free instantaneous intensity per channel: for u = A sin(w n),
  // u^2 + ((u[n+1] - u[n-1]) / (2 sin w))^2 = A^2 exactly. The running
  // average then only has to follow real changes, not the optical cycle.
  vec4 ut = (next - prev) / (2.0 * max(sin(uOmega), vec4(1e-6)));
  vec4 inst = c * c + ut * ut;
  vec4 I = texelFetch(uInt, ip, 0);
  oNext = next;
  oInt = I + uIntAlpha * (inst - I);
  oPsx = psxN;
  oPsy = psyN;
}`;

// ---------------------------------------------------------------------------
// Display: spectral channels -> linear sRGB through CIE 1931 weights, tone
// mapping, material overlay.
// ---------------------------------------------------------------------------
export const displayFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

in vec2 vUv;
out vec4 oColor;

uniform sampler2D uI0, uI1, uI2;   // intensity (mode 0) or field (modes 1, 2) per group
uniform sampler2D uAux;
uniform vec4 uWR[3], uWG[3], uWB[3];
uniform vec4 uLum[3];
uniform int uGroups;
uniform int uMode;          // 0 intensity, 1 waves (instantaneous energy), 2 signed field
uniform float uExposure;
uniform float uOverlay;
uniform vec2 uSize;
uniform vec3 uBackground;

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

vec3 toSRGB(vec3 c) {
  return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

vec3 spectral(vec4 v, int g) {
  return vec3(dot(uWR[g], v), dot(uWG[g], v), dot(uWB[g], v));
}

void main() {
  vec4 v0 = texture(uI0, vUv);
  vec4 v1 = uGroups > 1 ? texture(uI1, vUv) : vec4(0.0);
  vec4 v2 = uGroups > 2 ? texture(uI2, vUv) : vec4(0.0);

  vec3 col;
  if (uMode == 2) {
    float f = dot(uLum[0], v0) + dot(uLum[1], v1) + dot(uLum[2], v2);
    f *= uExposure;
    float m = 1.0 - exp(-abs(f) * 0.9);
    vec3 pos = vec3(1.0, 0.55, 0.15);
    vec3 neg = vec3(0.15, 0.45, 1.0);
    col = (f > 0.0 ? pos : neg) * m;
  } else {
    if (uMode == 1) { v0 = 2.0 * v0 * v0; v1 = 2.0 * v1 * v1; v2 = 2.0 * v2 * v2; }
    vec3 lin = spectral(v0, 0) + spectral(v1, 1) + spectral(v2, 2);
    col = aces(max(lin, 0.0) * uExposure);
  }

  // Material overlay (computed from the group-0 aux texture at cell resolution).
  vec2 cell = vUv * uSize;
  ivec2 ic = ivec2(cell);
  vec4 a = texelFetch(uAux, ic, 0);
  float nx = texelFetch(uAux, ic + ivec2(1, 0), 0).z - texelFetch(uAux, ic - ivec2(1, 0), 0).z;
  float ny = texelFetch(uAux, ic + ivec2(0, 1), 0).z - texelFetch(uAux, ic - ivec2(0, 1), 0).z;
  float glass = clamp(a.z * 4.0, 0.0, 1.0);
  float edge = clamp(length(vec2(nx, ny)) * 2.5, 0.0, 1.0);
  vec3 base = uBackground + vec3(0.025, 0.05, 0.07) * glass * uOverlay;
  col = col + base * (1.0 - col);
  col = mix(col, vec3(0.55, 0.85, 1.0), edge * 0.35 * uOverlay);
  col = mix(col, vec3(0.20, 0.22, 0.26), a.y * uOverlay);

  oColor = vec4(toSRGB(col), 1.0);
}`;

// ---------------------------------------------------------------------------
// Probe: samples a group's intensity texture along a segment (bilinear).
// ---------------------------------------------------------------------------
export const probeFS = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 oValue;
uniform sampler2D uTex;
uniform vec2 uA, uB;
uniform float uCount;
uniform vec2 uSize;

vec4 fetchC(ivec2 p) { return texelFetch(uTex, clamp(p, ivec2(0), ivec2(uSize) - 1), 0); }

void main() {
  float t = (gl_FragCoord.x - 0.5) / max(uCount - 1.0, 1.0);
  vec2 p = mix(uA, uB, t) - 0.5;
  vec2 f = fract(p);
  ivec2 i = ivec2(floor(p));
  vec4 v = mix(mix(fetchC(i), fetchC(i + ivec2(1, 0)), f.x),
               mix(fetchC(i + ivec2(0, 1)), fetchC(i + ivec2(1, 1)), f.x), f.y);
  oValue = v;
}`;
