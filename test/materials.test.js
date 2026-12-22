import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BK7, FusedSilica, SF11, Water, Diamond } from '../src/materials.js';
import { spectralWeights, visibleSpectrum } from '../src/color.js';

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

test('white balance: equal channel intensities map to neutral white', () => {
  for (const n of [4, 8, 12]) {
    const w = spectralWeights(visibleSpectrum(n));
    const sum = (a) => a.reduce((s, v) => s + v, 0);
    close(sum(w.r), 1, 1e-6, `red, ${n} λ`);
    close(sum(w.g), 1, 1e-6, `green, ${n} λ`);
    close(sum(w.b), 1, 1e-6, `blue, ${n} λ`);
  }
});
