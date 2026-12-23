// Glass primitives for the 3D caustics renderer. Units are arbitrary scene
// units (think centimetres), y is up and the floor is the plane y = 0.
// Rotations are Euler angles in degrees, applied X, then Y, then Z.

const DEG = Math.PI / 180;

function rotationRows([rx = 0, ry = 0, rz = 0] = []) {
  const [cx, sx] = [Math.cos(rx * DEG), Math.sin(rx * DEG)];
  const [cy, sy] = [Math.cos(ry * DEG), Math.sin(ry * DEG)];
  const [cz, sz] = [Math.cos(rz * DEG), Math.sin(rz * DEG)];
  // R = Rz * Ry * Rx ; the shader needs R^T (world -> local), whose rows are R's columns.
  const R = [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
  return [0, 1, 2].map((c) => [R[0][c], R[1][c], R[2][c]]);
}

const len = (v) => Math.hypot(...v);

/** World-space AABB [minx, miny, minz, maxx, maxy, maxz] of a local box [lo, hi] placed at center with rotation rows (R^T). */
function worldBox(center, rows, lo, hi) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const l = [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]];
    for (let i = 0; i < 3; i++) {
      const w = center[i] + rows[0][i] * l[0] + rows[1][i] * l[1] + rows[2][i] * l[2];
      box[i] = Math.min(box[i], w);
      box[i + 3] = Math.max(box[i + 3], w);
    }
  }
  return box;
}

/** AABB of a set of points padded by r. */
function pointsBox(points, r) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      box[i] = Math.min(box[i], p[i] - r);
      box[i + 3] = Math.max(box[i + 3], p[i] + r);
    }
  }
  return box;
}

/**
 * Every primitive also takes these looks:
 *   color:   the colour white light takes after crossing one scene unit of the glass
 *            ([r, g, b], 0..1); omitted, the glass is clear
 *   density: how strongly coloured, as a multiple of that (default 1)
 *   glass:   its own material (a Material, e.g. Diamond); omitted, the renderer's glass
 */
class Primitive {
  constructor(rotation, { color = null, density = 1, glass = null } = {}) {
    this.rotation = rotation ?? [0, 0, 0];
    Object.assign(this, { color, density, glass });
  }

  /** Absorption coefficients (1/unit) at red, green and blue for the tint. */
  get sigma() {
    if (!this.color) return [0, 0, 0];
    return this.color.map((c) => -Math.log(Math.min(1, Math.max(c, 0.002))) * this.density);
  }
}

export class Sphere extends Primitive {
  constructor({ center = [0, 1, 0], radius = 1, ...look } = {}) {
    super(undefined, look);
    Object.assign(this, { center, radius });
  }
  encode() {
    return { type: 0, A: [...this.center, this.radius], B: [0, 0, 0, 0], C: [0, 0, 0, 0],
      rot: rotationRows(), bound: [...this.center, this.radius], box: pointsBox([this.center], this.radius) };
  }
}

/** Box with rounded edges; size is the full extent [x, y, z]. */
export class RoundBox extends Primitive {
  constructor({ center = [0, 1, 0], size = [1, 1, 1], round = 0.05, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, size, round });
  }
  encode() {
    const h = this.size.map((v) => v / 2);
    const rot = rotationRows(this.rotation);
    return { type: 1, A: [...this.center, 0], B: [...h, this.round], C: [0, 0, 0, 0],
      rot, bound: [...this.center, len(h)], box: worldBox(this.center, rot, h.map((v) => -v), h) };
  }
}

/**
 * A tapered, optionally bent glass drop (a rounded cone) running from `top`
 * (radius r1) to `tip` (radius r2). `bend` pushes its middle sideways and
 * `wobble` adds gentle bulges along its length.
 */
export class Drop extends Primitive {
  constructor({ top = [0, 4, 0], tip = [0, 0.2, 0], r1 = 0.6, r2 = 0.08, bend = [0, 0, 0], wobble = 0, ...look } = {}) {
    super(undefined, look);
    Object.assign(this, { top, tip, r1, r2, bend, wobble });
  }
  encode() {
    const b = this.tip.map((v, i) => v - this.top[i]);
    const mid = this.top.map((v, i) => v + b[i] / 2);
    const R = len(b) / 2 + Math.max(this.r1, this.r2) + len(this.bend) + Math.abs(this.wobble) + 0.05;
    // the bent centreline is a quadratic Bezier: its control polygon bounds it
    const ctrl = mid.map((v, i) => v + 2 * this.bend[i]);
    const pad = 1.1 * Math.max(this.r1, this.r2) + 2.4 * Math.abs(this.wobble) + 0.05;
    return { type: 2, A: [...this.top, this.r1], B: [...b, this.r2], C: [...this.bend, this.wobble],
      rot: rotationRows(), bound: [...mid, R], box: pointsBox([this.top, this.tip, ctrl], pad) };
  }
}

/** Triangular prism; the triangle (apex up) has side ~`size`, extruded along local z by `length`. */
export class Prism extends Primitive {
  constructor({ center = [0, 0.5, 0], size = 1, length = 4, round = 0.02, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, size, length, round });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const s = this.size, r = this.round;
    return { type: 3, A: [...this.center, 0], B: [this.size, this.length / 2, 0, this.round], C: [0, 0, 0, 0],
      rot, bound: [...this.center, Math.hypot(this.size, this.length / 2)],
      box: worldBox(this.center, rot, [-0.87 * s - r, -0.5 * s - r, -this.length / 2 - r], [0.87 * s + r, s + r, this.length / 2 + r]) };
  }
}

/** Torus around local y. */
export class Torus extends Primitive {
  constructor({ center = [0, 0.3, 0], radius = 1.5, tube = 0.3, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, radius, tube });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const R = this.radius + this.tube;
    return { type: 4, A: [...this.center, 0], B: [this.radius, this.tube, 0, 0], C: [0, 0, 0, 0],
      rot, bound: [...this.center, R], box: worldBox(this.center, rot, [-R, -this.tube, -R], [R, this.tube, R]) };
  }
}

/** A glass sheet with a flat underside and a rippled top surface, like still water. */
export class RippleSlab extends Primitive {
  constructor({ center = [0, 1.5, 0], size = [6, 0.3, 6], amplitude = 0.08, frequency = 2.2, phase = 0, round = 0.05, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, size, amplitude, frequency, phase, round });
  }
  encode() {
    const [w, t, d] = this.size;
    const rot = rotationRows(this.rotation);
    const a = Math.abs(this.amplitude) * 2.4;
    return { type: 5, A: [...this.center, 0], B: [w / 2, t, d / 2, this.round],
      C: [this.amplitude, this.frequency, this.phase, 0], rot,
      bound: [...this.center, Math.hypot(w / 2, d / 2, t) + this.amplitude * 2],
      box: worldBox(this.center, rot, [-w / 2, -t / 2 - a, -d / 2], [w / 2, t / 2 + a, d / 2]) };
  }
}

/**
 * A pressed-glass tumbler with a diamond pattern: an open, slightly flared
 * cup with a smooth inner wall and a thick base. Its outside carries pyramid
 * studs on a staggered diamond grid (`cells` around), then a plain ring, a band
 * of half-size diamonds and a smooth rim. `center` is the middle of its base.
 */
export class CutGlass extends Primitive {
  constructor({ center = [0, 0, 0], height = 2.6, radius = 1, flare = 1.12, wall = 0.08, base = 0.35,
    cells = 22, depth = 0.3, round = 0.03, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, height, radius, flare, wall, base, cells, depth, round });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const H = this.height, Rb = this.radius, Rt = this.radius * this.flare;
    const N = Math.max(3, Math.round(this.cells));
    // stud height as a fraction of a cell's width at mid height
    const dep = this.depth * (2 * Math.PI * ((Rb + Rt) / 2)) / N;
    const Rm = Math.max(Rb, Rt) + dep + this.round;
    const mid = [0, 1, 2].map((i) => this.center[i] + rot[1][i] * (H / 2));
    return { type: 6, A: [...this.center, H], B: [Rb, Rt, this.wall, this.base], C: [N, dep, this.round, 0],
      rot, bound: [...mid, Math.hypot(Rm, H / 2)], box: worldBox(this.center, rot, [-Rm, 0, -Rm], [Rm, H, Rm]) };
  }
}

/**
 * A stemmed wine glass: a thin, tulip-shaped bowl (part of an ellipse turned
 * about y, cut open at the rim), a slim stem with a knop and a thin round foot.
 * `center` is the middle of its foot, on the floor.
 */
export class Goblet extends Primitive {
  constructor({ center = [0, 0, 0], height = 3, bowlRadius = 0.85, bowlDepth = 1.05, wall = 0.06, stem = 0.08,
    foot = 0.75, footThickness = 0.08, knop = 0.16, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, height, bowlRadius, bowlDepth, wall, stem, foot, footThickness, knop });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const H = this.height, b = this.bowlDepth;
    // the rim sits a little above the bowl's widest point, so it closes in slightly
    const yc = H - 0.55 * b;
    const Rm = Math.max(this.bowlRadius, this.foot) + this.wall;
    const mid = [0, 1, 2].map((i) => this.center[i] + rot[1][i] * (H / 2));
    return { type: 7, A: [...this.center, H], B: [this.bowlRadius, b, this.wall, this.stem],
      C: [this.foot, this.footThickness, yc, this.knop],
      rot, bound: [...mid, Math.hypot(Rm, H / 2)], box: worldBox(this.center, rot, [-Rm, 0, -Rm], [Rm, H, Rm]) };
  }
}

/**
 * A glass apple or pear (`kind`), about `size` in radius, with a dimple at each
 * end, soft lobes around its lower half and a curved stem. `center` is the
 * middle of its body: an upright apple rests on the floor at y = 0.9 size, an
 * upright pear at y = 1.25 size. `rotation` lays it on its side.
 */
export class GlassFruit extends Primitive {
  constructor({ center = [0, 0.5, 0], size = 0.55, kind = 'apple', dimple = 0.22, lobes = 0.025, stem = 0.45, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, size, kind, dimple, lobes, stem });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const R = this.size, pear = this.kind === 'pear';
    const top = (pear ? 1.53 : 0.9) * R + this.stem * R + 0.1 * R;
    const lo = [-1.1 * R, -(pear ? 1.3 : 0.95) * R, -1.1 * R], hi = [1.1 * R, top, 1.1 * R];
    const box = worldBox(this.center, rot, lo, hi);
    const mid = [0, 1, 2].map((i) => (box[i] + box[i + 3]) / 2);
    return { type: 8, A: [...this.center, R], B: [pear ? 1 : 0, this.dimple, this.lobes, this.stem], C: [0, 0, 0, 0],
      rot, bound: [...mid, Math.hypot(1.1 * R, (hi[1] - lo[1]) / 2) + 0.01], box };
  }
}

// ---------------------------------------------------------------- cut gems
// Facet planes [nx, ny, nz, d] (inside where n·p <= d) of gems with girdle
// radius 1, girdle centred on y = 0. The shader folds space by the gem's
// symmetry and evaluates only the planes of one wedge (gemGLSL); the full sets
// below give the vertices, for resting a gem on the floor and its bounding box.

const GIRDLE = 0.02;        // half the girdle's thickness

const facet = (az, tilt, up, d) => {
  const a = az * DEG, t = tilt * DEG;
  return [Math.sin(t) * Math.cos(a), up * Math.cos(t), Math.sin(t) * Math.sin(a), d];
};

/**
 * Round brilliant (57 facets) in ideal proportions: table 57 %, crown 34.5°,
 * pavilion 40.75°, stars 22°, upper girdles 41°, lower girdles 41° (reaching
 * about two thirds of the way to the culet). Wedge planes: bezel, star, upper
 * girdle, pavilion main, lower girdle; then the table height.
 */
const BRILLIANT = (() => {
  const g = GIRDLE, rt = 0.57;
  const tb = 34.5, ts = 22, tu = 41, tp = 40.75, tl = 41;
  const yT = g + (1 - rt) * Math.tan(tb * DEG);
  const through = (t, rho, y) => Math.sin(t * DEG) * rho + Math.cos(t * DEG) * y;
  const fam = [
    [0, tb, 1, through(tb, 1, g)],                                         // bezels (kites)
    [22.5, ts, 1, through(ts, rt * Math.cos(22.5 * DEG), yT)],             // stars, along the table's edges
    [11.25, tu, 1, through(tu, 1, g)],                                     // upper girdles
    [0, tp, -1, through(tp, 1, g)],                                        // pavilion mains
    [11.25, tl, -1, through(tl, 1, g)],                                    // lower girdles
  ];
  const wedge = fam.map(([az, t, up, d]) => facet(az, t, up, d));
  const all = [[0, 1, 0, yT]];
  for (let k = 0; k < 8; k++) {
    for (const [az, t, up, d] of fam) {
      all.push(facet(az + 45 * k, t, up, d));
      if (az === 11.25) all.push(facet(-az + 45 * k, t, up, d));
    }
  }
  for (let i = 0; i < 64; i++) all.push(facet((360 * i) / 64, 90, 1, 1));   // the round girdle, as a 64-gon
  return { wedge, yT, all };
})();

/**
 * Emerald (step) cut: an octagon (corners cut at 45°) 1.45 times as long as it
 * is wide, with three steps on the crown (48°, 38°, 26°) and three on the
 * pavilion (55°, 45°, 38°, meeting in a keel). Planes for one quadrant (|x|, |z|).
 */
const EMERALD = (() => {
  const g = GIRDLE, a = 1, b = 1 / 1.45, c = 0.22;
  const sides = [[[1, 0], a], [[0, 1], b], [[Math.SQRT1_2, Math.SQRT1_2], (a + b - c) * Math.SQRT1_2]];
  const crown = [[48, 0.09], [38, 0.09], [26, 0.09]], pav = [[55, 0.12], [45, 0.16], [38, 1]];
  const quad = [];
  let yT = g;
  for (const [up, steps] of [[1, crown], [-1, pav]]) {
    let s = 0, y = g;
    for (const [t, w] of steps) {
      for (const [h, o] of sides) {
        quad.push([Math.sin(t * DEG) * h[0], up * Math.cos(t * DEG), Math.sin(t * DEG) * h[1],
          Math.sin(t * DEG) * (o - s) + Math.cos(t * DEG) * y]);
      }
      y += w * Math.tan(t * DEG);
      s += w;
    }
    if (up === 1) yT = y;
  }
  for (const [h, o] of sides) quad.push([h[0], 0, h[1], o]);
  const all = [[0, 1, 0, yT]];
  for (const [sx, sz] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) for (const p of quad) all.push([p[0] * sx, p[1], p[2] * sz, p[3]]);
  return { quad, yT, all, halfWidth: b };
})();

/** Vertices of the convex polytope {p : n·p <= d}: every feasible meeting point of three planes. */
function polytopeVertices(planes) {
  const V = [];
  const n = planes.length;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) {
    const [a, b, c] = [planes[i], planes[j], planes[k]];
    const det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
    if (Math.abs(det) < 1e-9) continue;
    // Cramer's rule
    const p = [
      (a[3] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[3] * c[2] - b[2] * c[3]) + a[2] * (b[3] * c[1] - b[1] * c[3])) / det,
      (a[0] * (b[3] * c[2] - b[2] * c[3]) - a[3] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[3] - b[3] * c[0])) / det,
      (a[0] * (b[1] * c[3] - b[3] * c[1]) - a[1] * (b[0] * c[3] - b[3] * c[0]) + a[3] * (b[0] * c[1] - b[1] * c[0])) / det,
    ];
    if (planes.every((q) => q[0] * p[0] + q[1] * p[1] + q[2] * p[2] <= q[3] + 1e-7)) V.push(p);
  }
  return V;
}
const gemVertexCache = {};
const gemVertices = (cut) => (gemVertexCache[cut] ??= polytopeVertices((cut === 'emerald' ? EMERALD : BRILLIANT).all));

/** GLSL constants for the shader's gem distance (see sdGem in glsl.js). */
export function gemGLSL() {
  const v = (p) => `vec4(${p.map((x) => x.toFixed(7)).join(', ')})`;
  return `const vec4 GEM_B[5] = vec4[5](${BRILLIANT.wedge.map(v).join(', ')});
const float GEM_B_TABLE = ${BRILLIANT.yT.toFixed(7)};
const vec4 GEM_E[${EMERALD.quad.length}] = vec4[${EMERALD.quad.length}](${EMERALD.quad.map(v).join(', ')});
const float GEM_E_TABLE = ${EMERALD.yT.toFixed(7)};`;
}

/**
 * A cut gem: `cut` 'brilliant' (round, 57 facets) or 'emerald' (step cut).
 * `size` is the girdle's radius (the emerald cut's half length). It rests on
 * the floor: give `center` as [x, z] (or [x, y, z] to place it freely) and
 * tilt it with `rotation`; by default a brilliant lies on one of its pavilion
 * facets, table turned to the side, and an emerald cut lies table down.
 * Give it `glass: Diamond` for a diamond's fire, and a `color` for a coloured stone.
 */
export class Gem extends Primitive {
  constructor({ center = [0, 0], size = 0.5, cut = 'brilliant', spin = 0, rotation, ...look } = {}) {
    const tilt = cut === 'emerald' ? [180, 0, 0] : [40.75, 0, 0];
    super(rotation ?? [tilt[0], spin, tilt[2]], look);
    Object.assign(this, { center, size, cut });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const R = this.size;
    // world offsets of the vertices (rows are R^T: world = sum of rows[j] * local[j])
    const V = gemVertices(this.cut).map((p) => [0, 1, 2].map((i) => R * (rot[0][i] * p[0] + rot[1][i] * p[1] + rot[2][i] * p[2])));
    const c = this.center.length === 3 ? this.center : [this.center[0], -Math.min(...V.map((p) => p[1])), this.center[1]];
    const box = [0, 1, 2, 0, 1, 2].map((i, k) => (k < 3 ? Math.min : Math.max)(...V.map((p) => p[i])) + c[i]);
    return { type: 9, A: [...c, R], B: [this.cut === 'emerald' ? 1 : 0, 0, 0, 0], C: [0, 0, 0, 0],
      rot, bound: [...c, R * 1.05], box };
  }
}

// ------------------------------------------------------------ fluted vase

/** Radius of the vase's profile at height fraction t (matches vaseProfile in GLSL). */
const vaseProfile = (t) => {
  const s = Math.min(Math.max((t - 0.82) / 0.18, 0), 1);
  return 0.42 + 0.5 * Math.exp(-(((t - 0.36) / 0.26) ** 2)) + 0.12 * s * s * (3 - 2 * s);
};

/**
 * A blown baluster vase, open at the top: a full belly, a narrow neck and a
 * flared lip, its outside fluted with `ribs` rounded ribs that twist `twist`
 * turns from foot to lip (the inside stays smooth, so every rib is a lens).
 * `center` is the middle of its foot, `radius` scales its belly (about 0.92 of it).
 */
export class Vase extends Primitive {
  constructor({ center = [0, 0, 0], height = 3, radius = 1, ribs = 14, rib = 0.045, twist = 0.35, wall = 0.07, base = 0.22, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, height, radius, ribs, rib, twist, wall, base });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const H = this.height, R = this.radius;
    let slope = 0, rmax = 0;
    for (let i = 0; i <= 200; i++) {
      const t = i / 200;
      rmax = Math.max(rmax, vaseProfile(t));
      slope = Math.max(slope, Math.abs(vaseProfile(Math.min(1, t + 0.005)) - vaseProfile(Math.max(0, t - 0.005))) / 0.01);
    }
    // the field's steepest slope: the profile, the ribs around and their twist up the vase
    const g = Math.hypot(1, (slope * R) / H * (1 + this.rib), this.rib * this.ribs, (this.rib * rmax * R * this.twist * 2 * Math.PI) / H);
    const Rm = rmax * R * (1 + this.rib) + 0.01;
    const mid = [0, 1, 2].map((i) => this.center[i] + rot[1][i] * (H / 2));
    return { type: 10, A: [...this.center, H], B: [R, this.ribs, this.rib, this.twist], C: [this.wall, this.base, 1 / g, 0],
      rot, bound: [...mid, Math.hypot(Rm, H / 2)], box: worldBox(this.center, rot, [-Rm, 0, -Rm], [Rm, H, Rm]) };
  }
}

// --------------------------------------------------------- crystal cluster

/**
 * A cluster of `count` (up to 9) quartz points growing out of the floor:
 * hexagonal columns with six-faced tips (faces at 38° to the axis, as in
 * quartz), leaning out by up to `spread` degrees. `size` is the tallest
 * point's length; `seed` picks the arrangement.
 */
export class Crystals extends Primitive {
  constructor({ center = [0, 0, 0], size = 1.5, count = 7, seed = 1, spread = 42, rotation, ...look } = {}) {
    super(rotation, look);
    Object.assign(this, { center, size, count, seed, spread });
  }
  encode() {
    const rot = rotationRows(this.rotation);
    const L = this.size * 1.25;
    const mid = [0, 1, 2].map((i) => this.center[i] + rot[1][i] * (L / 2));
    return { type: 11, A: [...this.center, this.size], B: [Math.min(9, Math.max(1, Math.round(this.count))), this.seed, this.spread * DEG, 0],
      C: [0, 0, 0, 0], rot, bound: [...mid, L * 1.2], box: worldBox(this.center, rot, [-L, -0.2 * this.size, -L], [L, L, L]) };
  }
}
