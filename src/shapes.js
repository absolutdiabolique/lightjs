// Scene geometry. Units are micrometres, y points down (screen convention),
// angles are in degrees and positive angles rotate clockwise on screen.

const DEG = Math.PI / 180;

function rotate(x, y, a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c * x - s * y, s * x + c * y];
}

export class Shape {
  constructor(material, { x = 0, y = 0, angle = 0, name } = {}) {
    this.material = material;
    this.x = x;
    this.y = y;
    this.angle = angle;
    this.name = name;
    this.parent = null;
  }

  /** World transform as { x, y, a } with a in radians. */
  worldTransform() {
    if (!this.parent) return { x: this.x, y: this.y, a: this.angle * DEG };
    const p = this.parent.worldTransform();
    const [dx, dy] = rotate(this.x, this.y, p.a);
    return { x: p.x + dx, y: p.y + dy, a: p.a + this.angle * DEG };
  }

  toLocal(px, py) {
    const t = this.worldTransform();
    return rotate(px - t.x, py - t.y, -t.a);
  }

  /** Does the world point (µm) lie inside the shape? */
  contains() { return false; }

  /** Flattened primitives in world coordinates (used by the engine). */
  primitives() { return []; }

  /** Closed outline(s) in world coordinates, for UI drawing. */
  outlines() {
    return this.primitives().map((p) => {
      if (p.type === 'circle') {
        return Array.from({ length: 48 }, (_, i) => {
          const a = (i / 48) * 2 * Math.PI;
          return [p.x + p.r * Math.cos(a), p.y + p.r * Math.sin(a)];
        });
      }
      if (p.type === 'rect') {
        return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
          const [dx, dy] = rotate(sx * p.hw, sy * p.hh, p.a);
          return [p.x + dx, p.y + dy];
        });
      }
      return p.points;
    });
  }
}

export class Circle extends Shape {
  constructor(material, { radius = 1, ...rest } = {}) {
    super(material, rest);
    this.radius = radius;
  }
  contains(px, py) {
    const [x, y] = this.toLocal(px, py);
    return x * x + y * y <= this.radius * this.radius;
  }
  primitives() {
    const t = this.worldTransform();
    return [{ type: 'circle', material: this.material, x: t.x, y: t.y, r: this.radius }];
  }
}

export class Rect extends Shape {
  constructor(material, { width = 1, height = 1, ...rest } = {}) {
    super(material, rest);
    this.width = width;
    this.height = height;
  }
  contains(px, py) {
    const [x, y] = this.toLocal(px, py);
    return Math.abs(x) <= this.width / 2 && Math.abs(y) <= this.height / 2;
  }
  primitives() {
    const t = this.worldTransform();
    return [{ type: 'rect', material: this.material, x: t.x, y: t.y, hw: this.width / 2, hh: this.height / 2, a: t.a }];
  }
}

export class Polygon extends Shape {
  /** @param {number[][]} points local vertices [[x, y], ...] around the origin */
  constructor(material, { points = [], ...rest } = {}) {
    super(material, rest);
    this.points = points;
  }
  contains(px, py) {
    const [x, y] = this.toLocal(px, py);
    let inside = false;
    const pts = this.points;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  primitives() {
    const t = this.worldTransform();
    const points = this.points.map(([x, y]) => {
      const [dx, dy] = rotate(x, y, t.a);
      return [t.x + dx, t.y + dy];
    });
    return [{ type: 'polygon', material: this.material, points }];
  }
}

/** Several shapes that move and rotate together. Later children paint over earlier ones. */
export class Group extends Shape {
  constructor(children = [], opts = {}) {
    super(null, opts);
    this.children = [];
    children.forEach((c) => this.add(c));
  }
  add(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  set material(m) {
    if (!this.children) return;
    for (const c of this.children) if (!c.material?.conductor) c.material = m;
  }
  get material() { return this.children?.find((c) => !c.material?.conductor)?.material ?? null; }
  contains(px, py) { return this.children.some((c) => c.contains(px, py)); }
  primitives() { return this.children.flatMap((c) => c.primitives()); }
}

// ---------------------------------------------------------------------------
// Optical components
// ---------------------------------------------------------------------------

function sag(y, R) {
  if (!isFinite(R) || R === 0) return 0;
  const r = Math.abs(R);
  const yy = Math.min(Math.abs(y), r);
  return Math.sign(R) * (r - Math.sqrt(r * r - yy * yy));
}

/**
 * A spherical singlet lens with its axis along local +x.
 * r1: front radius (positive = convex towards −x); r2: back radius (positive = convex towards +x).
 * Infinity gives a flat face; negative radii make concave faces.
 */
export function lens(material, { x = 0, y = 0, angle = 0, diameter = 10, r1 = 12, r2 = 12, thickness, edge = 0.3, segments = 96 } = {}) {
  const h = diameter / 2;
  const tc = thickness ?? Math.max(edge + sag(h, r1) + sag(h, r2), 0.4);
  const front = [], back = [];
  for (let i = 0; i <= segments; i++) {
    const yy = -h + (2 * h * i) / segments;
    front.push([-tc / 2 + sag(yy, r1), yy]);
    back.push([tc / 2 - sag(yy, r2), yy]);
  }
  const points = [...front, ...back.reverse()];
  const p = new Polygon(material, { x, y, angle, points, name: 'lens' });
  p.focalLength = (nm) => {
    const n = material.index(nm);
    const c1 = isFinite(r1) ? 1 / r1 : 0, c2 = isFinite(r2) ? -1 / r2 : 0;
    const inv = (n - 1) * (c1 - c2 + ((n - 1) * tc * c1 * c2) / n);
    return 1 / inv;
  };
  return p;
}

/** Triangular prism with the apex pointing up (−y) before rotation. */
export function prism(material, { x = 0, y = 0, angle = 0, size = 8, apex = 60 } = {}) {
  const half = (apex * DEG) / 2;
  const height = size / 2 / Math.tan(half);
  const pts = [[0, -height], [size / 2, 0], [-size / 2, 0]];
  const cy = -height / 3; // centroid
  return new Polygon(material, { x, y, angle, points: pts.map(([px, py]) => [px, py - cy]), name: 'prism' });
}

/**
 * Binary (rectangular profile) transmission phase grating. The flat substrate
 * faces −x and the ridges point towards +x.
 */
export function grating(material, { x = 0, y = 0, angle = 0, period = 2, count = 6, depth = 0.55, duty = 0.5, base = 0.6 } = {}) {
  const L = period * count;
  const pts = [[-base, -L / 2]];
  for (let i = 0; i < count; i++) {
    const y0 = -L / 2 + i * period;
    const r0 = y0 + (period * (1 - duty)) / 2;
    const r1 = r0 + period * duty;
    pts.push([0, y0], [0, r0], [depth, r0], [depth, r1], [0, r1]);
  }
  pts.push([0, L / 2], [-base, L / 2]);
  return new Polygon(material, { x, y, angle, points: pts.map(([px, py]) => [px + base / 2, py]), name: 'grating' });
}

/** An opaque wall (default: perfect conductor) along local y with `count` slits. */
export function slits(material, { x = 0, y = 0, angle = 0, count = 2, width = 0.5, separation = 3, length = 16, thickness = 0.3 } = {}) {
  const g = new Group([], { x, y, angle, name: 'slits' });
  const centers = Array.from({ length: count }, (_, i) => (i - (count - 1) / 2) * separation);
  const edges = [-length / 2];
  for (const c of centers) edges.push(c - width / 2, c + width / 2);
  edges.push(length / 2);
  for (let i = 0; i < edges.length; i += 2) {
    const a = edges[i], b = edges[i + 1];
    if (b - a <= 0) continue;
    g.add(new Rect(material, { x: 0, y: (a + b) / 2, width: thickness, height: b - a }));
  }
  g.slitCenters = centers;
  return g;
}
