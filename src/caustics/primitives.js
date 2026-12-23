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

class Primitive {
  constructor(rotation) {
    this.rotation = rotation ?? [0, 0, 0];
  }
}

export class Sphere extends Primitive {
  constructor({ center = [0, 1, 0], radius = 1 } = {}) {
    super();
    Object.assign(this, { center, radius });
  }
  encode() {
    return { type: 0, A: [...this.center, this.radius], B: [0, 0, 0, 0], C: [0, 0, 0, 0],
      rot: rotationRows(), bound: [...this.center, this.radius], box: pointsBox([this.center], this.radius) };
  }
}

/** Box with rounded edges; size is the full extent [x, y, z]. */
export class RoundBox extends Primitive {
  constructor({ center = [0, 1, 0], size = [1, 1, 1], round = 0.05, rotation } = {}) {
    super(rotation);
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
  constructor({ top = [0, 4, 0], tip = [0, 0.2, 0], r1 = 0.6, r2 = 0.08, bend = [0, 0, 0], wobble = 0 } = {}) {
    super();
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
  constructor({ center = [0, 0.5, 0], size = 1, length = 4, round = 0.02, rotation } = {}) {
    super(rotation);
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
  constructor({ center = [0, 0.3, 0], radius = 1.5, tube = 0.3, rotation } = {}) {
    super(rotation);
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
  constructor({ center = [0, 1.5, 0], size = [6, 0.3, 6], amplitude = 0.08, frequency = 2.2, phase = 0, round = 0.05, rotation } = {}) {
    super(rotation);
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
    cells = 22, depth = 0.3, round = 0.03, rotation } = {}) {
    super(rotation);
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
    foot = 0.75, footThickness = 0.08, knop = 0.16, rotation } = {}) {
    super(rotation);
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
  constructor({ center = [0, 0.5, 0], size = 0.55, kind = 'apple', dimple = 0.22, lobes = 0.025, stem = 0.45, rotation } = {}) {
    super(rotation);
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
