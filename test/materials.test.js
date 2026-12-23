import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BK7, FusedSilica, SF11, Water, Diamond } from '../src/materials.js';
import { cieXYZ, xyzToLinearSRGB } from '../src/color.js';

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test('catalogue refractive indices at the sodium d line', () => {
  close(BK7.index(587.6), 1.5168, 2e-4, 'N-BK7 n_d');
  close(FusedSilica.index(587.6), 1.4585, 2e-4, 'fused silica n_d');
  close(SF11.index(587.6), 1.7847, 5e-4, 'SF11 n_d');
  close(Water.index(589.3), 1.333, 2e-3, 'water');
  close(Diamond.index(589.3), 2.417, 3e-3, 'diamond');
});

test('Abbe numbers', () => {
  close(BK7.abbe, 64.17, 0.3, 'N-BK7');
  close(FusedSilica.abbe, 67.8, 0.5, 'fused silica');
  close(SF11.abbe, 25.76, 0.3, 'SF11');
});

test('normal dispersion: blue is slower than red', () => {
  for (const m of [BK7, FusedSilica, SF11, Water, Diamond]) assert.ok(m.index(450) > m.index(650), m.name);
});

test('colour matching: luminance peaks near 555 nm, equal-energy white is neutral', () => {
  let peak = 0, peakNm = 0;
  const xyz = [0, 0, 0];
  for (let nm = 380; nm <= 780; nm += 1) {
    const c = cieXYZ(nm);
    if (c[1] > peak) { peak = c[1]; peakNm = nm; }
    for (let k = 0; k < 3; k++) xyz[k] += c[k];
  }
  close(peakNm, 556, 4, 'peak of y-bar');
  // equal-energy white (CIE E) has x = y = 1/3
  const sum = xyz[0] + xyz[1] + xyz[2];
  close(xyz[0] / sum, 1 / 3, 0.01, 'x chromaticity');
  close(xyz[1] / sum, 1 / 3, 0.01, 'y chromaticity');
  const rgb = xyzToLinearSRGB(xyz.map((v) => v / xyz[1]));
  for (const v of rgb) close(v, 1, 0.25, 'linear sRGB of E white');
});
