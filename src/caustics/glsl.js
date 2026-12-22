// GLSL for the 3D spectral caustics renderer.

export const MAX_PRIMS = 8;

// ---------------------------------------------------------------------------
// Shared: scene signed distance field, normals, marching, Fresnel, spectrum.
// ---------------------------------------------------------------------------
export const sceneGLSL = /* glsl */ `
#define MAX_PRIMS ${MAX_PRIMS}
uniform int uPrimCount;
uniform vec4 uPA[MAX_PRIMS];
uniform vec4 uPB[MAX_PRIMS];
uniform vec4 uPC[MAX_PRIMS];
uniform vec4 uPR0[MAX_PRIMS];   // world -> local rotation rows; uPR0.w = type
uniform vec4 uPR1[MAX_PRIMS];
uniform vec4 uPR2[MAX_PRIMS];
uniform vec4 uPBound[MAX_PRIMS];
uniform float uSmooth;
uniform float uNTable[32];      // refractive index, 380..720 nm

float smin(float a, float b, float k) {
  if (k <= 0.0) return min(a, b);
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

float sdRoundCone(vec3 p, vec3 a, vec3 b, float r1, float r2) {
  vec3 ba = b - a;
  float l2 = dot(ba, ba);
  float rr = r1 - r2;
  float a2 = l2 - rr * rr;
  float il2 = 1.0 / l2;
  vec3 pa = p - a;
  float y = dot(pa, ba);
  float z = y - l2;
  vec3 xv = pa * l2 - ba * y;
  float x2 = dot(xv, xv);
  float y2 = y * y * l2;
  float z2 = z * z * l2;
  float k = sign(rr) * rr * rr * x2;
  if (sign(z) * a2 * z2 > k) return sqrt(x2 + z2) * il2 - r2;
  if (sign(y) * a2 * y2 < k) return sqrt(x2 + y2) * il2 - r1;
  return (sqrt(x2 * a2 * il2) + y * rr) * il2 - r1;
}

float primSDF(int i, vec3 p) {
  vec4 A = uPA[i], B = uPB[i], C = uPC[i];
  int type = int(uPR0[i].w + 0.5);
  vec3 q = p - A.xyz;
  q = vec3(dot(uPR0[i].xyz, q), dot(uPR1[i].xyz, q), dot(uPR2[i].xyz, q));
  if (type == 0) {
    return length(q) - A.w;
  } else if (type == 1) {
    vec3 d = abs(q) - B.xyz + B.w;
    return length(max(d, 0.0)) + min(max(d.x, max(d.y, d.z)), 0.0) - B.w;
  } else if (type == 2) {
    vec3 b = B.xyz;
    float h = clamp(dot(q, b) / dot(b, b), 0.0, 1.0);
    q -= C.xyz * (4.0 * h * (1.0 - h));
    float d = sdRoundCone(q, vec3(0.0), b, A.w, B.w);
    // hand-blown irregularity: bulges along the length plus a lumpy surface
    float taper = mix(A.w, B.w, h) / max(A.w, 1e-3);
    d -= C.w * (sin(h * 17.0) * h + 1.4 * taper * sin(q.x * 5.3 + q.y * 2.1) * sin(q.z * 4.7 - q.y * 1.6 + q.x * 1.1));
    return d * 0.7;
  } else if (type == 3) {
    vec2 h = B.xy - B.w;
    vec3 a = abs(q);
    return max(a.z - h.y, max(a.x * 0.866025 + q.y * 0.5, -q.y) - h.x * 0.5) - B.w;
  } else if (type == 4) {
    vec2 t = vec2(length(q.xz) - B.x, q.y);
    return length(t) - B.y;
  } else {
    float f = C.y, ph = C.z;
    vec2 w = q.xz;
    float disp = C.x * (sin(dot(w, vec2(0.80, 0.60)) * f + ph)
                      + 0.70 * sin(dot(w, vec2(-0.39, 0.92)) * f * 1.37 - ph * 1.1)
                      + 0.40 * sin(dot(w, vec2(0.95, -0.31)) * f * 2.13 + ph * 1.7)
                      + 0.25 * sin(dot(w, vec2(-0.70, -0.71)) * f * 3.10 - ph * 2.3));
    float dy = max(q.y - (0.5 * B.y + disp), -0.5 * B.y - q.y);
    vec2 dxz = abs(q.xz) - B.xz + B.w;
    vec3 d = vec3(dxz.x, dy, dxz.y);
    return (length(max(d, 0.0)) + min(max(d.x, max(d.y, d.z)), 0.0) - B.w) * 0.6;
  }
}

float sdScene(vec3 p) {
  float d = 1e5;
  for (int i = 0; i < MAX_PRIMS; i++) {
    if (i >= uPrimCount) break;
    vec4 bs = uPBound[i];
    float db = length(p - bs.xyz) - bs.w;
    float di = db > max(d, 0.0) + 0.3 ? db : primSDF(i, p);
    d = smin(d, di, uSmooth);
  }
  return d;
}

vec3 calcNormal(vec3 p) {
  const vec2 k = vec2(1.0, -1.0);
  const float h = 6e-4;
  return normalize(k.xyy * sdScene(p + k.xyy * h) + k.yyx * sdScene(p + k.yyx * h) +
                   k.yxy * sdScene(p + k.yxy * h) + k.xxx * sdScene(p + k.xxx * h));
}

// March from outside the glass; returns hit distance or -1. Rays are first
// clipped against the primitives' bounding spheres, so most rays (floor,
// background) skip marching entirely.
float marchOutside(vec3 ro, vec3 rd, float tmax) {
  float t0 = 1e9, t1 = -1.0;
  for (int i = 0; i < MAX_PRIMS; i++) {
    if (i >= uPrimCount) break;
    vec4 bs = uPBound[i];
    vec3 oc = ro - bs.xyz;
    float b = dot(oc, rd);
    float R = bs.w + uSmooth + 0.02;
    float h = b * b - (dot(oc, oc) - R * R);
    if (h < 0.0) continue;
    h = sqrt(h);
    t0 = min(t0, max(-b - h, 0.0));
    t1 = max(t1, -b + h);
  }
  if (t1 < 0.0 || t0 > tmax) return -1.0;
  tmax = min(tmax, t1);
  float t = t0;
  for (int i = 0; i < 160; i++) {
    float d = sdScene(ro + rd * t);
    if (d < 3e-4 * (1.0 + t)) return t;
    t += d * 0.9;
    if (t > tmax) break;
  }
  return -1.0;
}

// March from inside the glass to the exit surface.
float marchInside(vec3 ro, vec3 rd) {
  float t = 0.0;
  for (int i = 0; i < 120; i++) {
    float d = -sdScene(ro + rd * t);
    if (d < 3e-4) return t;
    t += max(d * 0.9, 1e-3);
    if (t > 40.0) break;
  }
  return t;
}

float fresnel(float cosi, float etai, float etat) {
  cosi = clamp(abs(cosi), 0.0, 1.0);
  float sint = etai / etat * sqrt(max(0.0, 1.0 - cosi * cosi));
  if (sint >= 1.0) return 1.0;
  float cost = sqrt(max(0.0, 1.0 - sint * sint));
  float rs = (etat * cosi - etai * cost) / (etat * cosi + etai * cost);
  float rp = (etai * cosi - etat * cost) / (etai * cosi + etat * cost);
  return 0.5 * (rs * rs + rp * rp);
}

float iorAt(float nm) {
  float x = clamp((nm - 380.0) / 340.0, 0.0, 1.0) * 31.0;
  int i = min(int(floor(x)), 30);
  return mix(uNTable[i], uNTable[i + 1], x - float(i));
}

float lobe(float x, float mu, float s1, float s2) {
  float t = (x - mu) / (x < mu ? s1 : s2);
  return exp(-0.5 * t * t);
}

// Linear sRGB response of one wavelength (CIE 1931 fit), unnormalised and clamped.
vec3 spectrumRGB(float nm) {
  float X = 1.056 * lobe(nm, 599.8, 37.9, 31.0) + 0.362 * lobe(nm, 442.0, 16.0, 26.7) - 0.065 * lobe(nm, 501.1, 20.4, 26.2);
  float Y = 0.821 * lobe(nm, 568.8, 46.9, 40.5) + 0.286 * lobe(nm, 530.9, 16.3, 31.1);
  float Z = 1.217 * lobe(nm, 437.0, 11.8, 36.0) + 0.681 * lobe(nm, 459.0, 26.0, 13.8);
  vec3 c = vec3(3.2406 * X - 1.5372 * Y - 0.4986 * Z,
               -0.9689 * X + 1.8758 * Y + 0.0415 * Z,
                0.0557 * X - 0.2040 * Y + 1.0570 * Z);
  return max(c, 0.0);
}
`;

// ---------------------------------------------------------------------------
// Photon pass: one vertex per photon on a grid over the floor region. Each is
// traced from the light through the glass to the floor; triangles of the grid
// are rasterised into the caustic map with intensity = source area / landed
// area, which gives sharp, noise-free caustics.
// ---------------------------------------------------------------------------
export const photonVS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${sceneGLSL}
uniform int uGridN;
uniform vec2 uJitter;
uniform vec4 uRegion;      // min x, min z, size x, size z
uniform vec3 uLightDir;    // direction light travels (y < 0)
uniform float uTop;
uniform float uIor;
out vec2 vOld;
out vec2 vNew;
out float vEnergy;
out float vCode;

void main() {
  int i = gl_VertexID % uGridN;
  int j = gl_VertexID / uGridN;
  vec2 uv = (vec2(i, j) + uJitter) / float(uGridN - 1);
  vec2 fp = uRegion.xy + uv * uRegion.zw;
  vec3 rd = uLightDir;
  vec3 ro = vec3(fp.x, 0.0, fp.y) - rd * (uTop / -rd.y);
  float energy = 1.0;
  float code = 0.0;

  // Flat state machine (one call site per march / normal keeps compile times low).
  bool inside = false;
  bool dead = false;
  for (int it = 0; it < 40; it++) {
    float t;
    if (!inside) {
      if (rd.y > -1e-3) { dead = true; break; }
      t = marchOutside(ro, rd, -ro.y / rd.y);
      if (t < 0.0) break;                     // reached the floor
    } else {
      t = marchInside(ro, rd);
    }
    vec3 p = ro + rd * t;
    vec3 n = calcNormal(p);
    p -= n * sdScene(p);                      // snap onto the surface so the offsets below are reliable
    if (!inside) {
      if (code > 2.5) { dead = true; break; } // at most three glass entries
      energy *= 1.0 - fresnel(dot(rd, n), 1.0, uIor);
      rd = refract(rd, n, 1.0 / uIor);
      ro = p - n * 2e-3;
      inside = true;
      code += 1.0;
    } else {
      vec3 rr = refract(rd, -n, uIor);
      if (dot(rr, rr) < 1e-6) {               // total internal reflection: light guided along the glass
        rd = reflect(rd, -n);
        ro = p - n * 2e-3;
      } else {
        energy *= 1.0 - fresnel(dot(rd, n), uIor, 1.0);
        rd = rr;
        ro = p + n * 2e-3;
        inside = false;
      }
    }
  }
  if (inside || dead) { energy = 0.0; code = 999.0; }

  vec2 hit = fp;
  if (rd.y < -1e-3) {
    vec3 h = ro + rd * (-ro.y / rd.y);
    hit = h.xz;
  } else {
    energy = 0.0;
    code = 999.0;
  }
  vOld = fp;
  vNew = hit;
  vEnergy = energy;
  vCode = code;
  gl_Position = vec4((hit - uRegion.xy) / uRegion.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

export const photonFS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vOld;
in vec2 vNew;
in float vEnergy;
in float vCode;
uniform vec3 uColor;
out vec4 oColor;
void main() {
  // Triangles whose corners took different paths straddle a silhouette: skip them.
  if (fwidth(vCode) > 0.01 || vEnergy <= 0.0) discard;
  vec2 ox = dFdx(vOld), oy = dFdy(vOld);
  vec2 nx = dFdx(vNew), ny = dFdy(vNew);
  float oldA = abs(ox.x * oy.y - ox.y * oy.x);
  float newA = abs(nx.x * ny.y - nx.y * ny.x);
  float I = min(oldA / max(newA, 1e-14), 250.0);
  oColor = vec4(uColor * I * vEnergy, 1.0);
}`;

export const fullscreenVS = /* glsl */ `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// Running average of a per-frame texture into an accumulation buffer.
export const accumulateFS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uPrev;
uniform sampler2D uFrame;
uniform float uBlend;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  o = mix(texelFetch(uPrev, p, 0), texelFetch(uFrame, p, 0), uBlend);
}`;

// ---------------------------------------------------------------------------
// Camera pass: spectral path tracer. Each pixel sample picks one wavelength,
// so the glass refracts every colour differently (true dispersion) and the
// image converges over frames. Floor lighting comes from the caustic map.
// ---------------------------------------------------------------------------
export const renderFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${sceneGLSL}
uniform sampler2D uCaustic;
uniform vec2 uCausticSize;
uniform vec4 uRegion;
uniform sampler2D uPrev;
uniform float uBlend;
uniform vec2 uRes;
uniform float uFrame;
uniform vec3 uCamPos;
uniform vec3 uCamRight, uCamUp, uCamFwd;
uniform float uTanHalfFov;
uniform float uAperture;
uniform float uFocus;
uniform vec3 uCWNorm;
uniform vec3 uLightDir;
uniform float uLightIntensity;
uniform vec3 uLightColor;
uniform vec3 uSpot;          // centre x, centre z, radius
uniform float uAbsorb;
uniform float uFloorTone;
out vec4 oColor;

uint rngState;
float rnd() {
  rngState = rngState * 747796405u + 2891336453u;
  uint w = ((rngState >> ((rngState >> 28u) + 4u)) ^ rngState) * 277803737u;
  w = (w >> 22u) ^ w;
  return float(w) / 4294967296.0;
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return s;
}

vec3 causticAt(vec2 xz) {
  vec2 uv = (xz - uRegion.xy) / uRegion.zw;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return vec3(1.0);
  vec2 p = uv * uCausticSize - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  ivec2 mx = ivec2(uCausticSize) - 1;
  vec3 a = texelFetch(uCaustic, clamp(i, ivec2(0), mx), 0).rgb;
  vec3 b = texelFetch(uCaustic, clamp(i + ivec2(1, 0), ivec2(0), mx), 0).rgb;
  vec3 c = texelFetch(uCaustic, clamp(i + ivec2(0, 1), ivec2(0), mx), 0).rgb;
  vec3 d = texelFetch(uCaustic, clamp(i + ivec2(1, 1), ivec2(0), mx), 0).rgb;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

vec3 floorRadiance(vec3 p, vec3 cw) {
  float spot = exp(-dot(p.xz - uSpot.xy, p.xz - uSpot.xy) / (uSpot.z * uSpot.z));
  float tone = uFloorTone * (0.75 + 0.5 * fbm(p.xz * 1.7)) * (0.9 + 0.2 * vnoise(p.xz * 40.0));
  vec3 light = cw * uLightColor * causticAt(p.xz) * (uLightIntensity * -uLightDir.y) * spot;
  return tone * (light + 0.004);
}

vec3 envRadiance(vec3 rd) {
  float sun = pow(max(dot(rd, -uLightDir), 0.0), 900.0) * 60.0;
  float glow = pow(max(dot(rd, -uLightDir), 0.0), 12.0) * 0.08;
  // two tall soft boxes for highlights on the glass
  float az = atan(rd.x, -rd.z);
  float box1 = smoothstep(0.16, 0.10, abs(az - 0.9)) * smoothstep(-0.05, 0.25, rd.y) * smoothstep(0.95, 0.7, rd.y);
  float box2 = smoothstep(0.10, 0.06, abs(az + 1.3)) * smoothstep(0.0, 0.3, rd.y) * smoothstep(0.9, 0.6, rd.y);
  return vec3(0.002) + (sun + glow) * uLightColor + vec3(1.4 * box1 + 0.7 * box2);
}

void main() {
  rngState = uint(gl_FragCoord.x) * 1973u + uint(gl_FragCoord.y) * 9277u + uint(uFrame) * 26699u + 1u;
  rnd(); rnd();

  float lambda = 390.0 + 310.0 * rnd();
  float ior = iorAt(lambda);
  vec3 cw = spectrumRGB(lambda) / uCWNorm;

  vec2 px = gl_FragCoord.xy + vec2(rnd(), rnd()) - 0.5;
  vec2 ndc = (px / uRes) * 2.0 - 1.0;
  ndc.x *= uRes.x / uRes.y;
  vec3 dir = normalize(uCamFwd + (uCamRight * ndc.x + uCamUp * ndc.y) * uTanHalfFov);
  vec3 focusPt = uCamPos + dir * (uFocus / dot(dir, uCamFwd));
  float r = sqrt(rnd()) * uAperture;
  float a = 6.2831853 * rnd();
  vec3 ro = uCamPos + (uCamRight * cos(a) + uCamUp * sin(a)) * r;
  vec3 rd = normalize(focusPt - ro);

  float tp = 1.0;
  vec3 col = vec3(0.0);
  bool inside = false;
  for (int b = 0; b < 16; b++) {
    float t;
    if (!inside) {
      float tFloor = rd.y < -1e-4 ? -ro.y / rd.y : 1e9;
      t = marchOutside(ro, rd, min(tFloor, 80.0));
      if (t < 0.0) {
        if (tFloor < 1e8) col += tp * floorRadiance(ro + rd * tFloor, cw);
        else col += tp * envRadiance(rd) * cw;
        break;
      }
    } else {
      t = marchInside(ro, rd);
      tp *= exp(-uAbsorb * t);
    }
    vec3 p = ro + rd * t;
    vec3 n = calcNormal(p);
    p -= n * sdScene(p);
    if (!inside) {
      float F = fresnel(dot(rd, n), 1.0, ior);
      if (rnd() < F) { rd = reflect(rd, n); ro = p + n * 2e-3; }
      else { rd = refract(rd, n, 1.0 / ior); ro = p - n * 2e-3; inside = true; }
    } else {
      vec3 rr = refract(rd, -n, ior);
      float F = fresnel(dot(rd, n), ior, 1.0);
      if (dot(rr, rr) < 1e-6 || rnd() < F) { rd = reflect(rd, -n); ro = p - n * 2e-3; }
      else { rd = rr; ro = p + n * 2e-3; inside = false; }
    }
  }
  col = min(col, vec3(40.0));   // tame rare fireflies
  vec3 prev = texelFetch(uPrev, ivec2(gl_FragCoord.xy), 0).rgb;
  oColor = vec4(mix(prev, col, uBlend), 1.0);
}`;

// ---------------------------------------------------------------------------
// Post: bloom (bright pass + separable blur) and final composite with lens
// chromatic aberration, tone mapping, vignette and film grain.
// ---------------------------------------------------------------------------
const bilinear = /* glsl */ `
vec3 sampleBilinear(sampler2D t, vec2 uv, vec2 size) {
  vec2 p = uv * size - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  ivec2 mx = ivec2(size) - 1;
  vec3 a = texelFetch(t, clamp(i, ivec2(0), mx), 0).rgb;
  vec3 b = texelFetch(t, clamp(i + ivec2(1, 0), ivec2(0), mx), 0).rgb;
  vec3 c = texelFetch(t, clamp(i + ivec2(0, 1), ivec2(0), mx), 0).rgb;
  vec3 d = texelFetch(t, clamp(i + ivec2(1, 1), ivec2(0), mx), 0).rgb;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}`;

export const brightFS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform vec2 uSrcSize;
uniform float uExposure;
out vec4 o;
${bilinear}
void main() {
  vec2 px = 1.0 / uSrcSize;
  vec3 c = vec3(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
    c += sampleBilinear(uSrc, vUv + vec2(x, y) * px * 1.5, uSrcSize);
  c = c / 9.0 * uExposure;
  float l = max(c.r, max(c.g, c.b));
  o = vec4(c * smoothstep(0.6, 2.0, l), 1.0);
}`;

export const blurFS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform vec2 uDir;     // texel step
out vec4 o;
void main() {
  const float w[7] = float[7](0.1585, 0.1465, 0.1156, 0.0779, 0.0448, 0.0220, 0.0092);
  vec3 c = texture(uSrc, vUv).rgb * w[0];
  for (int i = 1; i < 7; i++) {
    c += texture(uSrc, vUv + uDir * float(i)).rgb * w[i];
    c += texture(uSrc, vUv - uDir * float(i)).rgb * w[i];
  }
  o = vec4(c, 1.0);
}`;

export const compositeFS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uHdr;
uniform vec2 uHdrSize;
uniform sampler2D uBloom;
uniform float uExposure;
uniform float uBloomStrength;
uniform float uChromatic;
uniform float uGrain;
uniform float uVignette;
uniform float uTime;
out vec4 o;
${bilinear}

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 c = vUv - 0.5;
  float ca = uChromatic * 0.004 * dot(c, c) * 4.0;
  vec3 hdr;
  hdr.r = sampleBilinear(uHdr, 0.5 + c * (1.0 + ca), uHdrSize).r;
  hdr.g = sampleBilinear(uHdr, vUv, uHdrSize).g;
  hdr.b = sampleBilinear(uHdr, 0.5 + c * (1.0 - ca), uHdrSize).b;
  vec3 col = hdr * uExposure + texture(uBloom, vUv).rgb * uBloomStrength;
  col = aces(col);
  float v = smoothstep(0.95, 0.25, length(c * vec2(1.1, 1.0)));
  col *= mix(1.0, v, uVignette);
  col = pow(col, vec3(1.0 / 2.2));
  float g = hash(gl_FragCoord.xy + fract(uTime) * 1000.0) + hash(gl_FragCoord.xy * 1.7 - fract(uTime * 1.3) * 777.0) - 1.0;
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col += g * uGrain * (0.35 + 0.65 * sqrt(lum));
  o = vec4(col, 1.0);
}`;
