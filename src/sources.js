// Light sources. Units: micrometres, degrees (0 = towards +x, positive =
// clockwise on screen), femtoseconds.

class Source {
  constructor({ x = 0, y = 0, amplitude = 1, pulse = null, phase = 0 } = {}) {
    this.x = x;
    this.y = y;
    this.amplitude = amplitude;
    /** null for continuous wave, or { duration (fs, 1/e half width), delay (fs) } */
    this.pulse = pulse;
    this.phase = phase;
    this.enabled = true;
  }
}

/**
 * A plane wave launched from a line segment of length `width` centred on
 * (x, y), travelling along `angle`. With `waist` > 0 the transverse profile is
 * Gaussian (a Gaussian beam with 1/e amplitude radius `waist` at the source).
 * Directional by default: no light is emitted backwards.
 */
export class PlaneWave extends Source {
  constructor({ angle = 0, width = 10, waist = 0, directional = true, ...rest } = {}) {
    super(rest);
    this.type = 'line';
    this.angle = angle;
    this.width = width;
    this.waist = waist;
    this.directional = directional;
  }
}

export class GaussianBeam extends PlaneWave {
  constructor({ waist = 1.5, width, ...rest } = {}) {
    super({ waist, width: width ?? waist * 6, ...rest });
  }
}

/** An isotropic point emitter (a line source perpendicular to the 2D plane). */
export class PointSource extends Source {
  constructor(opts = {}) {
    super(opts);
    this.type = 'point';
  }
}
