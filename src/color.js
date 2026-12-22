// Spectral colour: CIE 1931 2° observer (multi-lobe Gaussian fit by
// Wyman, Sloan & Shirley 2013) and conversion to linear sRGB.

function g(x, mu, s1, s2) {
  const t = (x - mu) / (x < mu ? s1 : s2);
  return Math.exp(-0.5 * t * t);
}

/** CIE 1931 colour matching functions at wavelength `nm`. */
export function cieXYZ(nm) {
  const x = 1.056 * g(nm, 599.8, 37.9, 31.0) + 0.362 * g(nm, 442.0, 16.0, 26.7) - 0.065 * g(nm, 501.1, 20.4, 26.2);
  const y = 0.821 * g(nm, 568.8, 46.9, 40.5) + 0.286 * g(nm, 530.9, 16.3, 31.1);
  const z = 1.217 * g(nm, 437.0, 11.8, 36.0) + 0.681 * g(nm, 459.0, 26.0, 13.8);
  return [x, y, z];
}

export function xyzToLinearSRGB([x, y, z]) {
  return [
    3.2406 * x - 1.5372 * y - 0.4986 * z,
    -0.9689 * x + 1.8758 * y + 0.0415 * z,
    0.0557 * x - 0.2040 * y + 1.0570 * z,
  ];
}

/** Display colour (linear sRGB, max component 1) of a single wavelength. */
export function wavelengthToRGB(nm) {
  const c = xyzToLinearSRGB(cieXYZ(nm)).map((v) => Math.max(v, 0));
  const m = Math.max(...c, 1e-9);
  return c.map((v) => v / m);
}

/**
 * Per-channel weights mapping channel intensities to linear sRGB.
 * With three or more wavelengths the weights are white balanced so equal
 * intensity in every channel displays as neutral white (an equal-energy
 * light source). With one or two, each channel shows its own hue.
 * Returns { r: Float32Array(n), g, b, lum }.
 */
export function spectralWeights(wavelengths) {
  const n = wavelengths.length;
  const rgb = [];
  const lum = [];
  const sorted = [...wavelengths].sort((a, b) => a - b);
  for (let i = 0; i < n; i++) {
    const nm = wavelengths[i];
    // bandwidth each sample represents (trapezoid over the sorted list)
    const k = sorted.indexOf(nm);
    const lo = k > 0 ? (sorted[k] + sorted[k - 1]) / 2 : nm - 20;
    const hi = k < n - 1 ? (sorted[k] + sorted[k + 1]) / 2 : nm + 20;
    const bw = n >= 3 ? hi - lo : 1;
    const xyz = cieXYZ(nm);
    rgb.push(xyzToLinearSRGB(xyz).map((v) => v * bw));
    lum.push(xyz[1] * bw);
  }
  const out = { r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), lum: new Float32Array(n) };
  if (n >= 3) {
    const sum = [0, 1, 2].map((c) => rgb.reduce((s, v) => s + v[c], 0));
    const lsum = lum.reduce((s, v) => s + v, 0);
    for (let i = 0; i < n; i++) {
      out.r[i] = rgb[i][0] / sum[0];
      out.g[i] = rgb[i][1] / sum[1];
      out.b[i] = rgb[i][2] / sum[2];
      out.lum[i] = lum[i] / lsum;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const c = wavelengthToRGB(wavelengths[i]);
      out.r[i] = c[0] / n;
      out.g[i] = c[1] / n;
      out.b[i] = c[2] / n;
      out.lum[i] = 1 / n;
    }
  }
  return out;
}

/** Evenly spaced visible wavelengths (nm). */
export function visibleSpectrum(count, min = 420, max = 680) {
  if (count === 1) return [550];
  return Array.from({ length: count }, (_, i) => min + ((max - min) * i) / (count - 1));
}
