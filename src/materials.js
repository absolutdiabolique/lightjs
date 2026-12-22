// Optical materials with real dispersion (Sellmeier / Cauchy fits).
// Wavelengths are in nanometres.

let nextId = 1;

export class Material {
  /**
   * @param {object} o
   * @param {string} o.name
   * @param {number} [o.n]           constant refractive index
   * @param {number[][]} [o.sellmeier] [[B, C(µm²)], ...]: n² = 1 + Σ B λ² / (λ² − C)
   * @param {number[]} [o.cauchy]    [A, B(µm²), C(µm⁴)]: n = A + B/λ² + C/λ⁴
   * @param {number} [o.absorption]  intensity attenuation coefficient, 1/µm
   * @param {boolean} [o.conductor]  perfect electric conductor (opaque metal)
   */
  constructor(o) {
    this.id = nextId++;
    this.name = o.name ?? 'material';
    this.n = o.n ?? 1;
    this.sellmeier = o.sellmeier ?? null;
    this.cauchy = o.cauchy ?? null;
    this.absorption = o.absorption ?? 0;
    this.conductor = !!o.conductor;
  }

  /** Refractive index at wavelength `nm`. */
  index(nm) {
    const l = nm / 1000;
    if (this.sellmeier) {
      const l2 = l * l;
      let n2 = 1;
      for (const [B, C] of this.sellmeier) n2 += (B * l2) / (l2 - C);
      return Math.sqrt(n2);
    }
    if (this.cauchy) {
      const [A, B = 0, C = 0] = this.cauchy;
      return A + B / (l * l) + C / (l * l * l * l);
    }
    return this.n;
  }

  /** Abbe number (n_d − 1) / (n_F − n_C): lower means more dispersive. */
  get abbe() {
    return (this.index(587.6) - 1) / (this.index(486.1) - this.index(656.3));
  }
}

/** A non-dispersive dielectric with index `n`. */
export function dielectric(n, name = `n=${n}`) {
  return new Material({ name, n });
}

export const Vacuum = new Material({ name: 'Vacuum', n: 1 });
export const Air = new Material({ name: 'Air', n: 1.000277 });

export const BK7 = new Material({
  name: 'N-BK7 crown glass',
  sellmeier: [[1.03961212, 0.00600069867], [0.231792344, 0.0200179144], [1.01046945, 103.560653]],
});

export const FusedSilica = new Material({
  name: 'Fused silica',
  sellmeier: [[0.6961663, 0.0684043 ** 2], [0.4079426, 0.1162414 ** 2], [0.8974794, 9.896161 ** 2]],
});

export const SF11 = new Material({
  name: 'SF11 dense flint',
  sellmeier: [[1.73759695, 0.013188707], [0.313747346, 0.0623068142], [1.89878101, 155.23629]],
});

export const Water = new Material({
  name: 'Water',
  sellmeier: [
    [5.684027565e-1, 5.101829712e-3],
    [1.726177391e-1, 1.821153936e-2],
    [2.086189578e-2, 2.620722293e-2],
    [1.130748688e-1, 1.069792721e1],
  ],
});

export const Diamond = new Material({
  name: 'Diamond',
  sellmeier: [[0.3306, 0.175 ** 2], [4.3356, 0.106 ** 2]],
});

export const Metal = new Material({ name: 'Perfect conductor', conductor: true });
export const Absorber = new Material({ name: 'Absorber', n: 1, absorption: 8 });

export const Glasses = { BK7, FusedSilica, SF11, Diamond, Water };
