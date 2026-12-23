// GLSL for the 3D spectral caustics renderer.
import { gemGLSL } from './primitives.js';

export const MAX_PRIMS = 16;
export const MAX_GLASSES = 4;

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
uniform vec4 uPBoxC[MAX_PRIMS];   // tight world AABB: centre
uniform vec4 uPBoxE[MAX_PRIMS];   // half extents (padded for smoothing)
uniform vec4 uPM[MAX_PRIMS];      // look: absorption at red, green, blue (1/unit); w = glass slot
uniform float uSmooth;
uniform vec4 uNTable[${8 * MAX_GLASSES}];     // refractive index, 380..720 nm: 32 entries per glass slot, packed by 4

// Which primitive is nearest, baked beside the distance field (a primitive's index
// per voxel): the tracers look up the glass they enter here.
uniform highp usampler3D uMatTex;

// Which primitives can matter where: a bit mask per brick of 4 x 4 x 4 voxels of the
// primitives that may be the nearest (or blend into it) anywhere in the brick. The
// exact field only evaluates those, usually one or two of up to MAX_PRIMS.
uniform highp usampler3D uMaskTex;
uniform vec3 uBrickInv;         // 1 / brick size (world)

// Baked copy of sdScene in a 3D texture: marching takes big steps with one
// texture fetch, and only switches to the exact field within uSdfBand of a
// surface (and for normals), so surfaces and refraction stay exact.
uniform highp sampler3D uSdfTex;
uniform vec3 uSdfMin;           // world position of the first texel centre
uniform vec3 uSdfMax;           // world position of the last texel centre
uniform vec3 uSdfScale;         // world -> texture coordinate scale
uniform vec3 uSdfOffset;        // half-texel offset
uniform float uSdfBand;         // switch to the exact field below this distance
uniform float uSdfMargin;       // safety margin subtracted from coarse steps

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

// Height of the diamond studs at cell coordinates: a counts cells around, v
// cells up. Cells form a staggered diamond lattice (a square grid turned 45°),
// each a four-sided pyramid with ridges running around and up.
float diamondStud(float a, float v) {
  vec2 f = abs(fract(vec2(a + v, a - v)) - 0.5);
  return 1.0 - 2.0 * max(f.x, f.y);
}

// Pressed-glass tumbler, base at q.y = 0: B = (base radius, top radius, wall,
// base thickness), C = (cells around, stud height, edge rounding).
float sdCutGlass(vec3 q, float H, vec4 B, vec4 C) {
  float r = length(q.xz);
  float k = (B.y - B.x) / H;                    // radius slope (flare)
  float R = B.x + k * q.y;
  float cs = inversesqrt(1.0 + k * k);
  float N = C.x, dep = C.y, rr = C.z;
  float yn = q.y / H;
  float a = atan(q.z, q.x) * (N / 6.2831853);
  float cell = 6.2831853 * R / N;               // a cell's width here: square-looking diamonds
  float h = 0.0;
  if (yn > 0.07 && yn < 0.74) {
    float v = (q.y - 0.07 * H) / cell;
    h = dep * diamondStud(a, v);
  } else if (yn > 0.775 && yn < 0.885) {
    float v = (q.y - 0.775 * H) / (0.5 * cell);
    h = 0.5 * dep * diamondStud(2.0 * a + 0.5, v);
  } else if (yn > 0.745 && yn < 0.77) {
    h = 0.25 * dep;                             // the plain raised ring between the bands
  }
  // outer solid: flared cylinder with studs, rounded edges
  vec2 wo = vec2((r - R - h) * cs, abs(q.y - 0.5 * H) - 0.5 * H) + rr;
  float outer = length(max(wo, 0.0)) + min(max(wo.x, wo.y), 0.0) - rr;
  // the open cavity: smooth inner wall above the thick base
  vec2 wi = vec2((r - (R - B.z)) * cs, B.w - q.y) + rr;
  float cavity = length(max(wi, 0.0)) + min(max(wi.x, wi.y), 0.0) - rr;
  // stud facets slope by up to 2.83 dep / cell: scale to keep a safe distance bound
  float g = 2.83 * dep / (6.2831853 * B.x / N);
  return max(outer, -cavity) * inversesqrt(1.0 + g * g);
}

// Stemmed wine glass, base at q.y = 0, rim at H: B = (bowl radius, bowl half
// height, wall, stem radius), C = (foot radius, foot thickness, bowl centre
// height, knop radius). The bowl is a thin shell of an ellipse turned about y.
float sdGoblet(vec3 q, float H, vec4 B, vec4 C) {
  vec2 p = vec2(length(q.xz), q.y);
  vec2 ab = B.xy;
  vec2 e = p - vec2(0.0, C.z);
  float k0 = length(e / ab), k1 = length(e / (ab * ab));
  float bowl = max(abs(k0 * (k0 - 1.0) / max(k1, 1e-6)) - 0.5 * B.z, p.y - H);
  float stemTop = C.z - B.y + 0.5 * B.z;
  vec2 sd = vec2(p.x - B.w, abs(p.y - 0.5 * (C.y + stemTop)) - 0.5 * (stemTop - C.y));
  float stem = length(max(sd, 0.0)) + min(max(sd.x, sd.y), 0.0);
  float knop = length(p - vec2(0.0, mix(C.y, stemTop, 0.38))) - C.w;
  float rr = 0.45 * C.y;
  vec2 fw = vec2(p.x - C.x, abs(p.y - 0.5 * C.y) - 0.5 * C.y) + rr;
  float foot = length(max(fw, 0.0)) + min(max(fw.x, fw.y), 0.0) - rr;
  float d = smin(smin(stem, knop, 0.14), foot, 0.18);
  // the ellipse distance is approximate: scale for a safe bound
  return smin(d, bowl, 0.14) * 0.8;
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0)) - r;
}

// Glass fruit around local y, centred on its body: A.w = size R, B = (kind:
// 0 apple / 1 pear, dimple depth, lobe depth, stem length), all relative to R.
float sdFruit(vec3 q, float R, vec4 B) {
  float rho = length(q.xz);
  float d, top;
  if (B.x < 0.5) {
    // apple: a slightly squat ball, fuller at the shoulders
    d = (length(q / vec3(1.0, 0.9, 1.0)) - R) * 0.9 - 0.06 * R * smoothstep(-R, R, q.y);
    top = 0.9 * R;
  } else {
    // pear: a round body blended into a smaller top
    d = smin(length(q + vec3(0.0, 0.25 * R, 0.0)) - R, length(q - vec3(0.0, 0.95 * R, 0.0)) - 0.58 * R, 0.9 * R);
    top = 1.53 * R;
  }
  // five soft lobes around the lower half
  d -= B.z * R * sin(5.0 * atan(q.z, q.x)) * clamp(rho / R, 0.0, 1.0) * clamp(0.4 - q.y / R, 0.0, 1.0);
  // dimples at both ends: the surface sinks near the axis
  d += B.y * R * exp(-rho * rho / (0.09 * R * R));
  // a curved stem rising out of the top dimple
  float s = B.w * R;
  vec3 a = vec3(0.0, top - 0.2 * R, 0.0), m = vec3(0.04 * R, top + 0.55 * s, 0.0), e = vec3(0.14 * R, top + s, 0.03 * R);
  float stem = min(sdCapsule(q, a, m, 0.05 * R), sdCapsule(q, m, e, 0.042 * R));
  // the lobes and dimples bend the field: scale for a safe bound
  return smin(d, stem, 0.04 * R) * 0.7;
}

${gemGLSL()}

// Cut gem with girdle radius R: B.x = 0 round brilliant, 1 emerald cut. Space is
// folded by the gem's symmetry, so only one wedge's facet planes are evaluated:
// the eighth-turn sectors (mirrored) of the brilliant, the quadrant of the emerald.
// A convex polytope's distance is the largest of its planes' (exact inside, a
// lower bound outside), so facets stay perfectly flat and edges sharp.
float sdGem(vec3 q, float R, vec4 B) {
  q /= R;
  float d;
  if (B.x < 0.5) {
    float r = length(q.xz);
    float a = abs(mod(atan(q.z, q.x) + 0.39269908, 0.78539816) - 0.39269908);
    vec3 p = vec3(r * cos(a), q.y, r * sin(a));
    d = max(r - 1.0, p.y - GEM_B_TABLE);
    for (int k = 0; k < 5; k++) d = max(d, dot(p, GEM_B[k].xyz) - GEM_B[k].w);
  } else {
    vec3 p = vec3(abs(q.x), q.y, abs(q.z));
    d = p.y - GEM_E_TABLE;
    for (int k = 0; k < GEM_E.length(); k++) d = max(d, dot(p, GEM_E[k].xyz) - GEM_E[k].w);
  }
  return d * R;
}

// Baluster vase profile (radius / belly scale) at height fraction t; matches vaseProfile in JS.
float vaseProfile(float t) {
  float u = (t - 0.36) / 0.26;
  return 0.42 + 0.5 * exp(-u * u) + 0.12 * smoothstep(0.82, 1.0, t);
}

// Fluted vase, foot at q.y = 0: A.w = height, B = (radius, ribs, rib depth, twist
// turns), C = (wall, base thickness, distance scale). Ribs on the outside only.
float sdVase(vec3 q, float H, vec4 B, vec4 C) {
  float r = length(q.xz);
  float t = clamp(q.y / H, 0.0, 1.0);
  float R0 = B.x * vaseProfile(t);
  float ang = atan(q.z, q.x);
  float R = R0 * (1.0 + B.z * cos(B.y * ang + 6.2831853 * B.w * t));
  float outer = max(r - R, max(-q.y, q.y - H));
  // the cavity is open at the top: it runs on past the lip
  float cavity = max(r - (R0 - C.x), C.y - q.y);
  return max(outer, -cavity) * C.z;
}

float hash11(float x) { return fract(sin(x * 12.9898) * 43758.5453); }

// Quartz cluster: A.w = the tallest point's length, B = (count, seed, spread
// (radians)). Each point is a hexagonal column with a six-faced tip whose faces
// lean 38.2° off its axis, as quartz's do; they grow from just below the floor.
float sdCrystals(vec3 q, float S, vec4 B) {
  float d = 1e5;
  for (int k = 0; k < 9; k++) {
    if (float(k) >= B.x) break;
    float fk = float(k), h1 = hash11(B.y * 7.31 + fk * 1.37), h2 = hash11(B.y * 3.17 + fk * 2.91), h3 = hash11(B.y * 5.71 + fk * 0.73);
    float tilt = k == 0 ? 0.12 * B.z * h1 : B.z * (0.35 + 0.65 * h1);
    float az = fk * 2.39996 + h2 * 0.9;
    float len = S * (k == 0 ? 1.0 : 0.42 + 0.5 * h3);
    float rad = S * (k == 0 ? 0.17 : 0.09 + 0.07 * h3);
    vec3 u = vec3(sin(tilt) * cos(az), cos(tilt), sin(tilt) * sin(az));
    vec3 o = vec3(cos(az), 0.0, sin(az)) * (k == 0 ? 0.0 : S * 0.12 * (0.5 + h2)) - vec3(0.0, 0.15 * S, 0.0);
    vec3 v = q - o;
    float h = dot(v, u);
    vec3 w = v - h * u;
    vec3 e1 = normalize(vec3(u.y, -u.x, 0.0)), e2 = cross(u, e1);
    float sp = h2 * 6.2831853;
    vec2 xy = vec2(dot(w, e1), dot(w, e2));
    xy = abs(vec2(cos(sp) * xy.x - sin(sp) * xy.y, sin(sp) * xy.x + cos(sp) * xy.y));
    float apo = max(xy.y, 0.8660254 * xy.x + 0.5 * xy.y);   // hexagon's apothem distance
    float c = max(max(apo - rad, -h), 0.7859 * (apo - rad) + 0.6184 * (h - len));
    d = smin(d, c, 0.02 * S);
  }
  return d;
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
  } else if (type == 6) {
    return sdCutGlass(q, A.w, B, C);
  } else if (type == 7) {
    return sdGoblet(q, A.w, B, C);
  } else if (type == 8) {
    return sdFruit(q, A.w, B);
  } else if (type == 9) {
    return sdGem(q, A.w, B);
  } else if (type == 10) {
    return sdVase(q, A.w, B, C);
  } else if (type == 11) {
    return sdCrystals(q, A.w, B);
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
    // a heightfield's distance is overestimated by up to sqrt(1 + slope^2); the slope is at most 3.59 A f
    float g = 3.59 * abs(C.x) * f;
    return (length(max(d, 0.0)) + min(max(d.x, max(d.y, d.z)), 0.0) - B.w) * inversesqrt(1.0 + g * g);
  }
}

uint maskAt(vec3 p) {
  if (any(lessThan(p, uSdfMin)) || any(greaterThan(p, uSdfMax))) return 0xFFFFu;
  ivec3 b = clamp(ivec3((p - uSdfMin) * uBrickInv), ivec3(0), textureSize(uMaskTex, 0) - 1);
  return texelFetch(uMaskTex, b, 0).r;
}

float sdScene(vec3 p) {
  // visit only the primitives the brick allows, lowest first: one loop turn per set bit
  // (a loop over every slot that skips the rest costs ~30% more here)
  uint m = maskAt(p) & ((1u << uint(uPrimCount)) - 1u);
  float d = 1e5;
  for (int k = 0; k < MAX_PRIMS; k++) {
    if (m == 0u) break;
    uint low = m & (~m + 1u);
    m ^= low;
    int i = int(log2(float(low)) + 0.5);
    vec3 qb = abs(p - uPBoxC[i].xyz) - uPBoxE[i].xyz;
    float db = length(max(qb, 0.0));
    float di = db > max(d, 0.0) + 0.3 ? db : primSDF(i, p);
    d = smin(d, di, uSmooth);
  }
  return d;
}

// Lower bound of sdScene from the baked texture (valid outside the box too).
float sdCoarse(vec3 p) {
  vec3 c = clamp(p, uSdfMin, uSdfMax);
  float d = texture(uSdfTex, (c - uSdfMin) * uSdfScale + uSdfOffset).r;
  float o = length(p - c);
  return o > 0.0 ? max(o, d - o) : d;
}

// ---- Tracer state machine -------------------------------------------------
// Every iteration of a tracer loop does exactly ONE distance evaluation: a
// coarse step through the baked field, an exact step near a surface, or one
// of the four tetrahedral samples of the surface normal. Keeping a single
// call site for sdScene keeps the shader small (instruction cache) and keeps
// neighbouring pixels in lockstep, which is what makes the GPU fast here.
const int TR_CONTINUE = 0, TR_HIT = 1, TR_ESCAPED = 2, TR_LOST = 3;
const vec3 TETRA[4] = vec3[4](vec3(1.0, -1.0, -1.0), vec3(-1.0, -1.0, 1.0), vec3(-1.0, 1.0, -1.0), vec3(1.0));
const float NORMAL_H = 6e-4;

struct Tracer {
  vec3 ro, rd;      // current segment
  bool inside;      // inside the glass?
  bool begin;       // segment needs (re)initialising
  int mode;         // 0 = marching, 1..4 = sampling the normal
  float t, tEnd;    // march distance and segment end
  vec3 hitP, nacc;
  float dsum;
  vec3 p, n;        // on TR_HIT: surface point and outward normal; t = segment length
};

Tracer tracerStart(vec3 ro, vec3 rd) {
  Tracer tr;
  tr.ro = ro; tr.rd = rd; tr.inside = false; tr.begin = true; tr.mode = 0;
  tr.t = 0.0; tr.tEnd = 0.0; tr.hitP = vec3(0.0); tr.nacc = vec3(0.0); tr.dsum = 0.0;
  tr.p = vec3(0.0); tr.n = vec3(0.0, 1.0, 0.0);
  return tr;
}

// Clip an outside ray to where it could meet glass (bounding spheres and the
// baked field's box), ending at the floor. False if it cannot meet glass.
bool clipToGlass(vec3 ro, vec3 rd, out float t0, out float t1) {
  float tFloor = rd.y < -1e-4 ? -ro.y / rd.y : 80.0;
  vec3 safe = mix(vec3(1e-8), rd, step(1e-8, abs(rd)));
  vec3 inv = 1.0 / safe;
  t0 = 1e9; t1 = -1.0;
  for (int i = 0; i < MAX_PRIMS; i++) {
    if (i >= uPrimCount) break;
    vec3 ta = (uPBoxC[i].xyz - uPBoxE[i].xyz - ro) * inv;
    vec3 tb = (uPBoxC[i].xyz + uPBoxE[i].xyz - ro) * inv;
    vec3 tn = min(ta, tb), tf = max(ta, tb);
    float a = max(max(tn.x, tn.y), max(tn.z, 0.0));
    float b = min(min(tf.x, tf.y), tf.z);
    if (b < a) continue;
    t0 = min(t0, a);
    t1 = max(t1, b);
  }
  t1 = min(t1, tFloor);
  return t1 >= t0 && t1 >= 0.0;
}

int tracerStep(inout Tracer tr) {
  if (tr.begin) {
    tr.begin = false;
    tr.mode = 0;
    if (tr.inside) { tr.t = 0.0; tr.tEnd = 40.0; }
    else if (!clipToGlass(tr.ro, tr.rd, tr.t, tr.tEnd)) return TR_ESCAPED;
  }
  float s = tr.inside ? -1.0 : 1.0;
  vec3 q;
  if (tr.mode == 0) {
    q = tr.ro + tr.rd * tr.t;
    float dc = s * sdCoarse(q);
    if (dc > uSdfBand) {
      tr.t += dc - uSdfMargin;
      return tr.t > tr.tEnd ? (tr.inside ? TR_LOST : TR_ESCAPED) : TR_CONTINUE;
    }
  } else {
    q = tr.hitP + TETRA[tr.mode - 1] * NORMAL_H;
  }
  float d = sdScene(q);                       // the only call site
  if (tr.mode == 0) {
    d *= s;
    if (d < 3e-4 * (tr.inside ? 1.0 : 1.0 + tr.t)) {
      tr.hitP = q; tr.mode = 1; tr.nacc = vec3(0.0); tr.dsum = 0.0;
      return TR_CONTINUE;
    }
    tr.t += tr.inside ? max(d * 0.9, 1e-3) : d * 0.9;
    return tr.t > tr.tEnd ? (tr.inside ? TR_LOST : TR_ESCAPED) : TR_CONTINUE;
  }
  tr.nacc += TETRA[tr.mode - 1] * d;
  tr.dsum += d;
  tr.mode++;
  if (tr.mode < 5) return TR_CONTINUE;
  tr.n = normalize(tr.nacc);
  tr.p = tr.hitP - tr.n * (0.25 * tr.dsum);   // snap onto the surface (mean of the samples ~ sdScene(hitP))
  tr.mode = 0;
  return TR_HIT;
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

float nTable(int k) { return uNTable[k >> 2][k & 3]; }
float iorAt(int slot, float nm) {
  float x = clamp((nm - 380.0) / 340.0, 0.0, 1.0) * 31.0;
  int i = min(int(floor(x)), 30);
  int k = i + 32 * slot;
  return mix(nTable(k), nTable(k + 1), x - float(i));
}

// The primitive nearest to p (index into uPA...), from the baked voxel nearest to it.
int matAt(vec3 p) {
  vec3 c = clamp(p, uSdfMin, uSdfMax);
  ivec3 n = textureSize(uMatTex, 0);
  ivec3 i = clamp(ivec3((c - uSdfMin) * uSdfScale * vec3(n) + 0.5), ivec3(0), n - 1);
  return min(int(texelFetch(uMatTex, i, 0).r), MAX_PRIMS - 1);
}

// Extra absorption of a tinted glass at a wavelength: its red, green and blue
// coefficients spread over the spectrum by smooth bands (blue below ~495 nm,
// red above ~590 nm, green between).
float tintAbsorb(vec3 s, float nm) {
  float b = 1.0 - smoothstep(455.0, 530.0, nm), r = smoothstep(560.0, 625.0, nm);
  return s.b * b + s.r * r + s.g * (1.0 - b - r);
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
// Photon hits are stored in 8 x 8 blocks shuffled over the texture (x and y each by a
// multiplier coprime with the number of blocks): the trace pass's screen tiles then mix
// photons that cross glass (slow) with ones that miss it (fast), which keeps every GPU core
// busy. hitTexel gives the texel holding grid photon ij.
const hitsGLSL = /* glsl */ `
uniform ivec2 uHitBlocks;     // blocks across and down
uniform ivec2 uHitPerm;       // texel block -> photon block multipliers
uniform ivec2 uHitPermInv;    // their inverses
ivec2 hitTexel(ivec2 ij) { return ((ij >> 3) * uHitPermInv) % uHitBlocks * 8 + (ij & 7); }
`;

export const photonTraceFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${sceneGLSL}
uniform int uGridN;
uniform vec2 uJitter;
uniform vec4 uRegion;      // min x, min z, size x, size z
uniform vec3 uLightDir;    // direction light travels (y < 0)
uniform float uTop;
uniform float uIorS[${MAX_GLASSES}];  // index of each glass slot at this pass's wavelength
uniform float uAbsorbL;    // absorption coefficient of clear glass at this pass's wavelength
uniform float uLambda;     // this pass's wavelength, nm
out vec4 oHit;             // landed x, landed z, energy, path code
${hitsGLSL}
void main() {
  ivec2 f = ivec2(gl_FragCoord.xy);
  ivec2 ij = ((f >> 3) * uHitPerm) % uHitBlocks * 8 + (f & 7);   // the photon this texel holds
  if (ij.x >= uGridN || ij.y >= uGridN) { oHit = vec4(0.0, 0.0, 0.0, 999.0); return; }
  vec2 uv = (vec2(ij) + uJitter) / float(uGridN - 1);
  vec2 fp = uRegion.xy + uv * uRegion.zw;
  vec3 rd = uLightDir;
  vec3 ro = vec3(fp.x, 0.0, fp.y) - rd * (uTop / -rd.y);
  float energy = 1.0;
  float code = 0.0;          // number of glass entries: triangles mixing paths are dropped

  Tracer tr = tracerStart(ro, rd);
  int status = TR_LOST;
  int events = 0;
  float uIor = uIorS[0], absorb = uAbsorbL;
  for (int it = 0; it < 480; it++) {
    int ev = tracerStep(tr);
    if (ev == TR_CONTINUE) continue;
    if (ev != TR_HIT) { status = ev; break; }
    vec3 n = tr.n, p = tr.p;
    if (tr.inside) energy *= exp(-absorb * tr.t);     // Beer-Lambert along the segment just travelled
    if (!tr.inside) {
      if (code > 2.5) break;                  // at most three glass entries
      // the glass entered here: its index and tint
      vec4 m = uPM[matAt(p)];
      uIor = uIorS[int(m.w)];
      absorb = uAbsorbL + tintAbsorb(m.xyz, uLambda);
      energy *= 1.0 - fresnel(dot(tr.rd, n), 1.0, uIor);
      tr.rd = refract(tr.rd, n, 1.0 / uIor);
      tr.ro = p - n * 2e-3;
      tr.inside = true;
      code += 1.0;
    } else {
      vec3 rr = refract(tr.rd, -n, uIor);
      if (dot(rr, rr) < 1e-6) {               // total internal reflection: light guided along the glass
        tr.rd = reflect(tr.rd, -n);
        tr.ro = p - n * 2e-3;
      } else {
        energy *= 1.0 - fresnel(dot(tr.rd, n), uIor, 1.0);
        tr.rd = rr;
        tr.ro = p + n * 2e-3;
        tr.inside = false;
      }
    }
    tr.begin = true;
    if (++events >= 48) break;
  }

  vec2 hit = fp;
  if (status == TR_ESCAPED && tr.rd.y < -1e-3) {
    hit = (tr.ro + tr.rd * (-tr.ro.y / tr.rd.y)).xz;
  } else {
    energy = 0.0;
    code = 999.0;
  }
  oHit = vec4(hit, energy, code);
}`;

// Mesh pass: one vertex per traced photon; triangles of the photon grid are
// rasterised into the caustic map with intensity = source area / landed area.
// The grid is drawn in tiles of PHOTON_TILE x PHOTON_TILE cells, one instance each,
// without an index buffer: each vertex fetches its whole triangle, so a triangle that
// would only waste the rasteriser is dropped before it reaches it (all three vertices
// collapse to one point). Dropped: tiles where no photon touched glass (their light lands
// where it started, unchanged, and photonBaseFS fills it in); triangles whose corners
// took different paths (they straddle a silhouette); triangles with no energy; and
// triangles spread over more than uMaxSpread times their area (light leaving glass near
// grazing: it lands across the whole floor, ~100 layers deep, at a negligible intensity).
export const PHOTON_TILE = 16;
export const photonVS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
#define T ${PHOTON_TILE}
uniform highp sampler2D uHits;
uniform highp sampler2D uTiles;   // r > 0: some photon of the tile touched glass
uniform int uGridN;
uniform int uTileRow0;            // first tile row of this band
uniform vec2 uJitter;
uniform vec4 uRegion;
uniform float uMaxSpread;
flat out float vI;
out float vEnergy;
flat out float vCode;
${hitsGLSL}
const ivec2 CORNER[6] = ivec2[6](ivec2(0, 0), ivec2(1, 0), ivec2(0, 1), ivec2(1, 0), ivec2(1, 1), ivec2(0, 1));
void main() {
  gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);   // dropped unless drawn below
  vI = 0.0; vEnergy = 0.0; vCode = 0.0;
  int tn = textureSize(uTiles, 0).x;
  int tile = gl_InstanceID + uTileRow0 * tn;
  ivec2 t = ivec2(tile % tn, tile / tn);
  if (texelFetch(uTiles, t, 0).r == 0.0) return;
  int tri = gl_VertexID / 3, k = gl_VertexID - 3 * tri;
  int cell = tri >> 1, h = 3 * (tri & 1);
  ivec2 c = t * T + ivec2(cell % T, cell / T);
  if (c.x >= uGridN - 1 || c.y >= uGridN - 1) return;
  vec4 a = texelFetch(uHits, hitTexel(c + CORNER[h]), 0);
  vec4 b = texelFetch(uHits, hitTexel(c + CORNER[h + 1]), 0);
  vec4 d = texelFetch(uHits, hitTexel(c + CORNER[h + 2]), 0);
  if (a.w != b.w || a.w != d.w || max(a.z, max(b.z, d.z)) <= 0.0) return;
  vec2 e1 = b.xy - a.xy, e2 = d.xy - a.xy;
  float newA = abs(e1.x * e2.y - e1.y * e2.x);
  float oldA = uRegion.z * uRegion.w / float((uGridN - 1) * (uGridN - 1));   // twice a triangle's area, like newA
  if (newA > uMaxSpread * oldA) return;
  vec4 v = k == 0 ? a : k == 1 ? b : d;
  vI = min(oldA / max(newA, 1e-14), 250.0);
  vEnergy = v.z;
  vCode = v.w;
  gl_Position = vec4((v.xy - uRegion.xy) / uRegion.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

export const photonFS = /* glsl */ `#version 300 es
precision highp float;
flat in float vI;
in float vEnergy;
flat in float vCode;
uniform vec3 uColor;
out vec4 oColor;
void main() {
  // light that never touched glass is the same at every wavelength: splat it white
  // (the mean of uColor over the spectrum); only light through glass is dispersed
  vec3 c = vCode < 0.5 ? vec3(1.0) : uColor;
  oColor = vec4(c * vI * vEnergy, 1.0);
}`;

// Which tiles of the photon grid have a photon that touched glass (one texel per tile).
export const photonTilesFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
#define T ${PHOTON_TILE}
uniform highp sampler2D uHits;
uniform int uGridN;
out vec4 o;
${hitsGLSL}
void main() {
  ivec2 t0 = ivec2(gl_FragCoord.xy) * T;
  float any = 0.0;
  for (int y = 0; y <= T; y++)
    for (int x = 0; x <= T; x++) {
      ivec2 ij = min(t0 + ivec2(x, y), ivec2(uGridN - 1));
      if (texelFetch(uHits, hitTexel(ij), 0).w != 0.0) any = 1.0;
    }
  o = vec4(any, 0.0, 0.0, 1.0);
}`;

// The light of the tiles left out of the mesh: exactly 1 (white) wherever such a tile's
// cells lie, 0 elsewhere (tiles drawn as a mesh, and outside the grid).
export const photonBaseFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
#define T ${PHOTON_TILE}
uniform highp sampler2D uTiles;
uniform int uGridN;
uniform vec2 uJitter;
uniform vec2 uMapSize;
out vec4 o;
void main() {
  vec2 g = gl_FragCoord.xy / uMapSize * float(uGridN - 1) - uJitter;
  ivec2 cell = ivec2(floor(g));
  if (g.x < 0.0 || g.y < 0.0 || cell.x > uGridN - 2 || cell.y > uGridN - 2) { o = vec4(0.0); return; }
  o = texelFetch(uTiles, cell / T, 0).r == 0.0 ? vec4(1.0, 1.0, 1.0, 0.0) : vec4(0.0);
}`;

export const fullscreenVS = /* glsl */ `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// Bakes sdScene into one z-slice of the 3D distance texture.
export const bakeFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${sceneGLSL}
uniform vec3 uBakeMin;
uniform vec3 uBakeStep;
uniform float uSlice;
layout(location = 0) out vec4 o;
layout(location = 1) out uvec4 oMat;
void main() {
  vec3 p = uBakeMin + vec3(gl_FragCoord.xy - 0.5, uSlice) * uBakeStep;
  // only the primitives the brick mask allows: the field and the nearest one
  uint m = maskAt(p);
  float best = 1e9, d = 1e5;
  uint idx = 0u;
  for (int i = 0; i < MAX_PRIMS; i++) {
    if (i >= uPrimCount) break;
    if ((m & (1u << uint(i))) == 0u) continue;
    float di = primSDF(i, p);
    d = smin(d, di, uSmooth);
    if (di < best) { best = di; idx = uint(i); }
  }
  o = vec4(d, 0.0, 0.0, 1.0);
  oMat = uvec4(idx, 0u, 0u, 1u);
}`;

// Bakes one z-slice of the brick mask: the primitives within uMaskMargin of the
// nearest one at the brick's centre (the margin covers the brick's half diagonal
// twice over, plus the blend width, so no other primitive can win inside it).
export const bakeMaskFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${sceneGLSL}
uniform vec3 uBakeMin;
uniform vec3 uBrick;
uniform float uSlice;
uniform float uMaskMargin;
out uvec4 o;
void main() {
  vec3 p = uBakeMin + (vec3(gl_FragCoord.xy, uSlice + 0.5)) * uBrick;
  float d[MAX_PRIMS];
  float best = 1e9;
  for (int i = 0; i < MAX_PRIMS; i++) {
    d[i] = 1e9;
    if (i >= uPrimCount) break;
    d[i] = primSDF(i, p);
    best = min(best, d[i]);
  }
  uint m = 0u;
  for (int i = 0; i < MAX_PRIMS; i++) {
    if (i >= uPrimCount) break;
    if (d[i] <= best + uMaskMargin) m |= 1u << uint(i);
  }
  o = uvec4(m, 0u, 0u, 1u);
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

// Wave mode: smooth the caustic map's colour but not its brightness. Pass 0
// blurs along one axis; pass 1 blurs along the other and then rescales the
// blurred colour to the original brightness at each texel, so fringes stay
// sharp while the colour between them is averaged.
export const chromaBlurFS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uOrig;
uniform ivec2 uStep;
uniform float uSigma;      // texels
uniform int uPass;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), hi = textureSize(uSrc, 0) - 1;
  int R = min(int(ceil(2.5 * uSigma)), 24);
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int i = -24; i <= 24; i++) {
    if (i < -R || i > R) continue;
    float w = exp(-float(i * i) / (2.0 * uSigma * uSigma));
    acc += w * texelFetch(uSrc, clamp(p + i * uStep, ivec2(0), hi), 0);
    wsum += w;
  }
  acc /= wsum;
  if (uPass == 0) { o = acc; return; }
  vec4 a = texelFetch(uOrig, p, 0);
  float Y = dot(a.rgb, vec3(1.0 / 3.0)), Yb = dot(acc.rgb, vec3(1.0 / 3.0));
  o = vec4(Yb > 1e-5 ? acc.rgb * (Y / Yb) : a.rgb, a.a);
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
uniform vec2 uRes;           // full render resolution
uniform int uDiv;            // trace one pixel per uDiv x uDiv block this frame...
uniform ivec2 uOffset;       // ...namely this one
uniform bool uTiled;         // ...or, once every pixel has a sample, one 8 x 8 tile per uDiv x uDiv tiles
uniform ivec2 uGroups;       // tiled: groups of uDiv x uDiv tiles across and down
uniform ivec2 uPerm;         // tiled: tiles are shuffled, x and y each by a multiplier coprime with uGroups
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
uniform float uTint;         // extra absorption toward red and violet (iron-tinted glass)
uniform float uFloorTone;
uniform float uFloorGloss;   // strength of the floor's clear coat (1 = dielectric, n = 1.5)
uniform float uFloorRough;   // its GGX roughness
uniform float uAmbient;      // scale of the room light (everything but the key light)
uniform bool uIndirect;      // trace a second path from the floor (room light, reflections of the glass)
uniform vec3 uRoomIrr;       // cosine-weighted mean of the room's radiance over the sky (see envRadiance)
uniform float uTopLight;     // strength of the overhead diffuser
uniform float uSunCos;       // cos of the key light's angular radius
uniform float uSunRadiance;
uniform float uLamTab[65];   // inverse CDF of the wavelength density (see sampleLambda)
uniform int uMaxBounces;     // glass surfaces a camera path may meet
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
  // the outermost texels catch fewer photons (triangles there land partly outside):
  // treat them as outside the map, so its edge leaves no seam on the floor
  vec2 m = 1.5 / uCausticSize;
  if (any(lessThan(uv, m)) || any(greaterThan(uv, 1.0 - m))) return vec3(1.0);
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

// Albedo of the floor at p: a slightly mottled matte surface.
float floorAlbedo(vec3 p) {
  return uFloorTone * (0.75 + 0.5 * fbm(p.xz * 1.7)) * (0.9 + 0.2 * vnoise(p.xz * 40.0));
}

// Light the floor receives from the key light, through the glass (the caustic map).
vec3 floorDirect(vec3 p, vec3 cw) {
  float spot = exp(-dot(p.xz - uSpot.xy, p.xz - uSpot.xy) / (uSpot.z * uSpot.z));
  return cw * uLightColor * causticAt(p.xz) * (uLightIntensity * -uLightDir.y) * spot;
}

// GGX highlight of the key light on the floor's coat, evaluated directly (a tiny
// bright disc would only give fireflies if found by chance). Same convention as
// the diffuse term: radiance = BRDF * pi * received light.
float coatHighlight(vec3 v, float alpha) {
  vec3 l = -uLightDir;
  vec3 h = normalize(v + l);
  float nh = max(h.y, 0.0), nv = max(v.y, 1e-4), nl = max(l.y, 1e-4);
  float a2 = alpha * alpha;
  float dd = nh * nh * (a2 - 1.0) + 1.0;
  float D = a2 / (3.14159265 * dd * dd);
  float k = alpha * 0.5;
  float G = (nv / (nv * (1.0 - k) + k)) * (nl / (nl * (1.0 - k) + k));
  float F = uFloorGloss * (0.04 + 0.96 * pow(1.0 - max(dot(v, h), 0.0), 5.0));
  return D * G * F / (4.0 * nv * nl) * 3.14159265;
}

// Spectral absorption of the glass: clear in the green, a little more in the
// red and violet, like the faint tint of real glass seen through its thickness.
float absorbAt(float nm) {
  return uAbsorb + uTint * (smoothstep(560.0, 720.0, nm) + 0.5 * smoothstep(470.0, 390.0, nm));
}

// The room: a dark studio with two tall soft boxes, plus the key light's disc
// (only seen in reflections and refractions; its light on the floor comes
// from the caustic map and the coat highlight, so paths after a floor bounce leave it out).
vec3 envRadiance(vec3 rd, bool withSun) {
  float c = dot(rd, -uLightDir);
  float sun = withSun ? smoothstep(uSunCos - (1.0 - uSunCos) * 0.3, uSunCos + (1.0 - uSunCos) * 0.3, c) * uSunRadiance : 0.0;
  float glow = withSun ? pow(max(c, 0.0), 12.0) * 0.08 : 0.0;
  float az = atan(rd.x, -rd.z);
  float box1 = smoothstep(0.16, 0.10, abs(az - 0.9)) * smoothstep(-0.05, 0.25, rd.y) * smoothstep(0.95, 0.7, rd.y);
  float box2 = smoothstep(0.10, 0.06, abs(az + 1.3)) * smoothstep(0.0, 0.3, rd.y) * smoothstep(0.9, 0.6, rd.y);
  float top = uTopLight * smoothstep(0.8, 0.9, rd.y);
  return (sun + glow) * uLightColor + uAmbient * (vec3(0.002) + vec3(1.4 * box1 + 0.7 * box2)) + vec3(top);
}

// Wavelengths are drawn in proportion to the sum of the R, G and B responses: one-sample
// multiple importance sampling over the three channels (balance heuristic), so every
// sample's colour weight stays below 3 and light the eye barely sees is rarely traced.
// The density is tabulated as a piecewise-linear inverse CDF; pdf is the one sampled.
float sampleLambda(float u, out float pdf) {
  float s = u * 64.0;
  int i = min(int(s), 63);
  float a = uLamTab[i], b = uLamTab[i + 1];
  pdf = 1.0 / (64.0 * (b - a));
  return mix(a, b, s - float(i));
}

// The room's two soft boxes as a light to aim at: an az x height rectangle each,
// chosen by power. Density per solid angle (d(omega) = d(az) d(y) on the sphere).
const vec4 BOX1 = vec4(0.9, 0.16, 0.0, 0.95);   // centre az, half width, y from, y to
const vec4 BOX2 = vec4(-1.3, 0.10, 0.0, 0.9);
const float BOX1_P = 0.81;                       // share of the boxes' power (1.4 x area vs 0.7 x area)
vec3 sampleBoxes(float u1, float u2, float u3) {
  vec4 b = u1 < BOX1_P ? BOX1 : BOX2;
  float az = b.x + (2.0 * u2 - 1.0) * b.y;
  float y = mix(b.z, b.w, u3);
  float r = sqrt(max(0.0, 1.0 - y * y));
  return vec3(r * sin(az), y, -r * cos(az));
}
float boxesPdf(vec3 d) {
  float az = atan(d.x, -d.z), p = 0.0;
  if (abs(az - BOX1.x) < BOX1.y && d.y > BOX1.z && d.y < BOX1.w) p += BOX1_P / (2.0 * BOX1.y * (BOX1.w - BOX1.z));
  if (abs(az - BOX2.x) < BOX2.y && d.y > BOX2.z && d.y < BOX2.w) p += (1.0 - BOX1_P) / (2.0 * BOX2.y * (BOX2.w - BOX2.z));
  return p;
}
float ggxD(float nh, float a2) {
  float dd = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (3.14159265 * dd * dd);
}

vec3 cosineHemisphere(float u1, float u2) {
  float r = sqrt(u1), a = 6.2831853 * u2;
  return vec3(r * cos(a), sqrt(max(0.0, 1.0 - u1)), r * sin(a));
}

// GGX normal around +y (visible-normal sampling is not needed at this roughness).
vec3 ggxNormal(float alpha, float u1, float u2) {
  float t2 = alpha * alpha * u1 / max(1.0 - u1, 1e-6);
  float ct = inversesqrt(1.0 + t2), st = sqrt(max(0.0, 1.0 - ct * ct));
  float a = 6.2831853 * u2;
  return vec3(st * cos(a), ct, st * sin(a));
}

void main() {
  // Full-resolution pixel traced by this fragment. Tiled, each 8 x 8 block of fragments
  // traces a block of neighbouring pixels (their paths are alike, so they run well
  // together), but the blocks are shuffled over the image: the GPU hands out work by
  // screen area, and glass (slow) next to background (fast) would leave cores idle.
  ivec2 f = ivec2(gl_FragCoord.xy);
  ivec2 pix = uTiled ? (((f >> 3) * uPerm) % uGroups * uDiv + uOffset) * 8 + (f & 7) : f * uDiv + uOffset;
  if (pix.x >= int(uRes.x) || pix.y >= int(uRes.y)) { oColor = vec4(0.0); return; }
  rngState = uint(pix.x) * 1973u + uint(pix.y) * 9277u + uint(uFrame) * 26699u + 1u;
  rnd(); rnd();

  // Wavelengths stratified in space and time: neighbouring pixels start at evenly spread
  // points of the spectrum (the R2 low-discrepancy pattern), then each walks it by the
  // golden ratio, so any small patch covers the spectrum and colour noise averages out fast.
  float uL = fract(dot(vec2(pix), vec2(0.7548776662, 0.5698402910)) + uFrame * 0.6180339887);
  float lpdf;
  float lambda = sampleLambda(uL, lpdf);
  float ior = iorAt(0, lambda);    // of the glass the path is in (set on entering)
  float absorb = absorbAt(lambda);
  vec3 cw = spectrumRGB(lambda) / (uCWNorm * (310.0 * lpdf));

  vec2 px = vec2(pix) + vec2(rnd(), rnd());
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
  Tracer tr = tracerStart(ro, rd);
  int bounces = 0;
  int maxBounces = uMaxBounces;
  bool floorHit = false;     // the path has bounced off the floor once (the key light is then
                             // already counted: in the caustic map and the coat highlight)
  bool diffuse = false;      // ...diffusely: the room is then integrated in advance (uRoomIrr), and
                             // the path only finds what blocks or filters it (no soft-box noise)
  // Only refraction depends on the wavelength. A path that never refracts carries
  // every wavelength at once (white, the mean of cw), which removes colour noise
  // from the floor and reflections; refracted paths keep their single wavelength.
  bool dispersed = false;
  int maxIter = 34 * uMaxBounces;
  for (int it = 0; it < maxIter; it++) {
    int ev = tracerStep(tr);
    if (ev == TR_CONTINUE) continue;
    if (ev == TR_LOST) break;
    vec3 w = dispersed ? cw : vec3(1.0);
    if (ev == TR_ESCAPED) {
      if (tr.rd.y >= -1e-4) { col += tp * (diffuse ? uRoomIrr : envRadiance(tr.rd, !floorHit)) * w; break; }
      // the floor: a matte base under a rough clear coat
      vec3 p = tr.ro + tr.rd * (-tr.ro.y / tr.rd.y);
      float albedo = floorAlbedo(p);
      float cosV = clamp(-tr.rd.y, 0.0, 1.0);
      float F = uFloorGloss * (0.04 + 0.96 * pow(1.0 - cosV, 5.0));
      vec3 direct = floorDirect(p, w);
      col += tp * ((1.0 - F) * albedo + coatHighlight(-tr.rd, uFloorRough * uFloorRough)) * direct;
      if (floorHit || !uIndirect) break;      // one floor bounce per path
      floorHit = true;
      vec3 nd;
      if (rnd() < F) {                        // coat: glossy reflection
        // One-sample MIS: the direction comes from the GGX lobe or from the soft boxes,
        // weighted by the balance heuristic over both densities, so the boxes'
        // reflections converge without waiting for the lobe to find them.
        float alpha = uFloorRough * uFloorRough, a2 = alpha * alpha;
        vec3 v = -tr.rd;
        const float C_GGX = 0.7;
        float u1 = rnd(), u2 = rnd(), u3 = rnd();
        if (rnd() < C_GGX || uAmbient <= 0.0) nd = reflect(tr.rd, ggxNormal(alpha, u1, u2));
        else nd = sampleBoxes(u1, u2, u3);
        if (nd.y <= 0.0) break;
        vec3 h = normalize(v + nd);
        float nh = max(h.y, 0.0), vh = max(dot(v, h), 1e-4), nv = max(v.y, 1e-4), nl = max(nd.y, 1e-4);
        float D = ggxD(nh, a2);
        float pdf = D * nh / (4.0 * vh);
        if (uAmbient > 0.0) pdf = C_GGX * pdf + (1.0 - C_GGX) * boxesPdf(nd);
        float k = alpha * 0.5;
        float G = (nv / (nv * (1.0 - k) + k)) * (nl / (nl * (1.0 - k) + k));
        float Fh = uFloorGloss * (0.04 + 0.96 * pow(1.0 - vh, 5.0));
        // BRDF x cos / pdf, over the probability F of having taken the coat
        tp *= D * G * Fh / (4.0 * nv) / max(pdf * F, 1e-6);
        maxBounces = bounces + 4;             // enough for reflected glass to read as glass
      } else {                                // base: diffuse, lit by the room and the glass
        nd = cosineHemisphere(rnd(), rnd());
        tp *= albedo;
        diffuse = true;
        maxBounces = bounces + 2;             // room light only needs to cross the glass
      }
      tr = tracerStart(vec3(p.x, 1e-3, p.z), nd);
      continue;
    }
    vec3 n = tr.n, p = tr.p;
    if (!tr.inside) {
      // the glass met here: its index and tint
      vec4 m = uPM[matAt(p)];
      int slot = int(m.w);
      ior = iorAt(slot, lambda);
      absorb = absorbAt(lambda) + tintAbsorb(m.xyz, lambda);
      float F = fresnel(dot(tr.rd, n), 1.0, dispersed ? ior : nTable(15 + 32 * slot));
      if (rnd() < F) { tr.rd = reflect(tr.rd, n); tr.ro = p + n * 2e-3; }
      else { tr.rd = refract(tr.rd, n, 1.0 / ior); tr.ro = p - n * 2e-3; tr.inside = true; dispersed = true; }
    } else {
      tp *= exp(-absorb * tr.t);
      vec3 rr = refract(tr.rd, -n, ior);
      float F = fresnel(dot(tr.rd, n), ior, 1.0);
      if (dot(rr, rr) < 1e-6 || rnd() < F) { tr.rd = reflect(tr.rd, -n); tr.ro = p - n * 2e-3; }
      else { tr.rd = rr; tr.ro = p + n * 2e-3; tr.inside = false; }
    }
    tr.begin = true;
    if (++bounces >= maxBounces) break;
  }
  col = min(col, vec3(60.0));   // tame rare fireflies
  oColor = vec4(col, 1.0);
}`;

// Resolve: blend this frame's samples into the full-resolution accumulation.
// rgb = running mean, a = that pixel's sample count. Pixels not traced yet
// since the last reset show an upsampled preview from this frame's samples.
// Noise reduction works on colour at half resolution (colour noise is low-frequency
// once averaged), then puts the filtered colour back on the full-resolution
// brightness. Step 1: 2 x 2 average, plus how noisy that colour is. Single-wavelength
// samples make neighbouring pixels' colours jump at random, while real colour (a
// rainbow on the floor) changes smoothly, so the spread of colour (rgb over
// brightness) over 4 x 4 full-resolution pixels around the block estimates the
// noise. While only some pixels are traced yet, the rest are stretched from them into
// smooth blobs uSpacing pixels apart, and colour does not jump inside a blob. So a
// second estimate takes the 4 x 4 points uSpacing apart, one per blob, and the two
// are blended by uBlob, the share of pixels still stretched. Alpha holds the variance
// for the half-resolution pixel: a mean of 4 independent pixels, or of one blob.
export const denoiseDownFS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform int uSpacing;
uniform float uBlob;
out vec4 o;
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  ivec2 b = ivec2(gl_FragCoord.xy) * 2, hi = textureSize(uSrc, 0) - 1;
  vec3 sum = vec3(0.0);
  float var[2] = float[2](0.0, 0.0);
  for (int pass = 0; pass < (uBlob > 0.0 ? 2 : 1); pass++) {
    int sp = pass == 0 ? 1 : uSpacing;
    vec3 hs = vec3(0.0), hs2 = vec3(0.0);
    for (int dy = -1; dy <= 2; dy++)
      for (int dx = -1; dx <= 2; dx++) {
        vec3 c = texelFetch(uSrc, clamp(b + ivec2(dx, dy) * sp, ivec2(0), hi), 0).rgb;
        vec3 h = c / max(lum(c), 1e-4);
        hs += h;
        hs2 += h * h;
        if (pass == 0 && dx >= 0 && dx <= 1 && dy >= 0 && dy <= 1) sum += c;
      }
    vec3 m = hs / 16.0;
    vec3 v = max(hs2 / 16.0 - m * m, 0.0);
    var[pass] = v.r + v.g + v.b;
  }
  o = vec4(sum * 0.25, mix(var[0] * 0.25, var[1], uBlob));
}`;

// Step 2: one level of an edge-avoiding a-trous wavelet filter (5 x 5 B3-spline taps,
// uStep texels apart). A tap is weighted down when its brightness differs from this
// pixel's (relative to uSigma) and when its colour differs by more than the two
// pixels' colour noise explains (alpha), so real colour edges and gradients survive.
// Mode 0 averages only colour: the result keeps this pixel's own brightness.
// Mode 1 averages brightness too.
export const denoiseFS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform int uStep;
uniform int uMode;
uniform float uSigma;
uniform float uRobust;     // colour: cap on a tap's brightness relative to this pixel's (0: no cap)
uniform float uChromaK;    // colour differences up to ~sqrt(uChromaK) noise deviations count as noise
out vec4 o;
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), hi = textureSize(uSrc, 0) - 1;
  vec4 c0 = texelFetch(uSrc, p, 0);
  float y0 = lum(c0.rgb);
  vec3 h0 = c0.rgb / max(y0, 1e-4);
  const float K[3] = float[3](0.375, 0.25, 0.0625);
  vec3 acc = vec3(0.0);
  float wsum = 0.0, ysum = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec4 c = texelFetch(uSrc, clamp(p + ivec2(dx, dy) * uStep, ivec2(0), hi), 0);
      float y = lum(c.rgb);
      float e = (y - y0) / (uSigma * (y + y0) + 1e-4);
      vec3 dh = c.rgb / max(y, 1e-4) - h0;
      float w = K[abs(dx)] * K[abs(dy)] * exp(-e * e - dot(dh, dh) / (uChromaK * (c0.a + c.a) + 1e-3));
      // for colour, a tap's brightness counts at most uRobust x this pixel's, so one
      // bright sparkle (a single wavelength) cannot paint its whole neighbourhood
      float wc = uMode == 0 && uRobust > 0.0 ? w * min(1.0, uRobust * y0 / max(y, 1e-6)) : w;
      acc += wc * c.rgb;
      ysum += wc * y;
      wsum += w;
    }
  }
  vec3 r = uMode == 0 ? (ysum > 1e-6 ? acc * (y0 / ysum) : c0.rgb) : acc / wsum;
  o = vec4(max(r, 0.0), c0.a);
}`;

// Step 3: back to full resolution. Each pixel takes the colour (rgb over brightness)
// of the 4 nearest filtered half-resolution pixels, weighted by distance and by how
// close their brightness is to its own (so colour does not cross object edges), and
// keeps its own brightness. uMix blends in the filtered brightness too (mode 'full').
export const denoiseUpFS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uLow;
uniform float uMix;
out vec4 o;
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), hi = textureSize(uLow, 0) - 1;
  vec4 c0 = texelFetch(uSrc, p, 0);
  float y0 = lum(c0.rgb);
  vec2 q = (vec2(p) + 0.5) * 0.5 - 0.5;
  ivec2 i0 = ivec2(floor(q));
  vec2 f = q - vec2(i0);
  vec3 hsum = vec3(0.0);
  float wsum = 0.0, ysum = 0.0;
  for (int k = 0; k < 4; k++) {
    ivec2 d = ivec2(k & 1, k >> 1);
    vec3 c = texelFetch(uLow, clamp(i0 + d, ivec2(0), hi), 0).rgb;
    float y = lum(c);
    float e = (y - y0) / (0.5 * (y + y0) + 1e-4);
    float w = (d.x == 1 ? f.x : 1.0 - f.x) * (d.y == 1 ? f.y : 1.0 - f.y) * exp(-e * e) + 1e-4;
    hsum += w * c / max(y, 1e-4);
    ysum += w * y;
    wsum += w;
  }
  float yl = mix(y0, ysum / wsum, uMix);
  vec3 r = wsum > 2e-3 ? hsum / wsum * yl : c0.rgb;
  o = vec4(max(r, 0.0), c0.a);
}`;

export const resolveFS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uPrev;
uniform sampler2D uSample;
uniform int uDiv;
uniform ivec2 uOffset;
uniform ivec2 uSampleSize;
uniform bool uReset;
uniform bool uTiled;         // samples are 8 x 8 tiles, one per uDiv x uDiv tiles, shuffled (see renderFS)
uniform ivec2 uGroups;
uniform ivec2 uPermInv;      // inverse of renderFS's uPerm (modulo uGroups)
uniform float uMinBlend;     // > 0 keeps the image live while the scene animates
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 prev = texelFetch(uPrev, p, 0);
  float n = uReset ? 0.0 : prev.a;
  ivec2 cell = p / uDiv;
  bool traced = p - cell * uDiv == uOffset;
  if (uTiled) {
    ivec2 tile = p >> 3, group = tile / uDiv;
    traced = tile - group * uDiv == uOffset;
    cell = (group * uPermInv) % uGroups * 8 + (p & 7);
  }
  if (traced) {
    vec3 s = texelFetch(uSample, cell, 0).rgb;
    float w = max(1.0 / (n + 1.0), uMinBlend);
    o = vec4(n == 0.0 ? s : mix(prev.rgb, s, w), n + 1.0);
  } else if (n == 0.0 && !uTiled) {
    vec2 q = vec2(p - uOffset) / float(uDiv);
    ivec2 i = ivec2(floor(q));
    vec2 f = q - vec2(i);
    ivec2 mx = uSampleSize - 1;
    vec3 a = texelFetch(uSample, clamp(i, ivec2(0), mx), 0).rgb;
    vec3 b = texelFetch(uSample, clamp(i + ivec2(1, 0), ivec2(0), mx), 0).rgb;
    vec3 c = texelFetch(uSample, clamp(i + ivec2(0, 1), ivec2(0), mx), 0).rgb;
    vec3 d = texelFetch(uSample, clamp(i + ivec2(1, 1), ivec2(0), mx), 0).rgb;
    o = vec4(mix(mix(a, b, f.x), mix(c, d, f.x), f.y), 0.0);
  } else {
    o = prev;
  }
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
