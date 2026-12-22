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
      rot: rotationRows(), bound: [...this.center, this.radius] };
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
    return { type: 1, A: [...this.center, 0], B: [...h, this.round], C: [0, 0, 0, 0],
      rot: rotationRows(this.rotation), bound: [...this.center, len(h)] };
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
    return { type: 2, A: [...this.top, this.r1], B: [...b, this.r2], C: [...this.bend, this.wobble],
      rot: rotationRows(), bound: [...mid, R] };
  }
}

/** Triangular prism; the triangle (apex up) has side ~`size`, extruded along local z by `length`. */
export class Prism extends Primitive {
  constructor({ center = [0, 0.5, 0], size = 1, length = 4, round = 0.02, rotation } = {}) {
    super(rotation);
    Object.assign(this, { center, size, length, round });
  }
  encode() {
    return { type: 3, A: [...this.center, 0], B: [this.size, this.length / 2, 0, this.round], C: [0, 0, 0, 0],
      rot: rotationRows(this.rotation), bound: [...this.center, Math.hypot(this.size, this.length / 2)] };
  }
}

/** Torus around local y. */
export class Torus extends Primitive {
  constructor({ center = [0, 0.3, 0], radius = 1.5, tube = 0.3, rotation } = {}) {
    super(rotation);
    Object.assign(this, { center, radius, tube });
  }
  encode() {
    return { type: 4, A: [...this.center, 0], B: [this.radius, this.tube, 0, 0], C: [0, 0, 0, 0],
      rot: rotationRows(this.rotation), bound: [...this.center, this.radius + this.tube] };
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
    return { type: 5, A: [...this.center, 0], B: [w / 2, t, d / 2, this.round],
      C: [this.amplitude, this.frequency, this.phase, 0], rot: rotationRows(this.rotation),
      bound: [...this.center, Math.hypot(w / 2, d / 2, t) + this.amplitude * 2] };
  }
}
