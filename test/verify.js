// Physics validation: runs small simulations to steady state and compares
// measured quantities with analytic optics. Open test/verify.html.

import { LightSim, PlaneWave, GaussianBeam, Rect, grating, BK7 } from '../src/index.js';

const results = [];

function makeSim(width, height, wavelengths, extra = {}) {
  const canvas = document.createElement('canvas');
  return new LightSim(canvas, { width, height, resolution: 40, wavelengths, absorbingLayer: 1.2, ...extra });
}

function runToSteadyState(sim, distanceUm) {
  const steps = Math.ceil((distanceUm * sim.resolution) / sim.courant) + 2500;
  for (let done = 0; done < steps; done += 200) sim.advance(200);
  sim.gl.finish();
}

// Sub-sample peak position (parabolic fit) of samples[i*stride + ch] within [i0, i1).
function peak(arr, stride, ch, i0, i1) {
  let best = i0;
  for (let i = i0; i < i1; i++) if (arr[i * stride + ch] > arr[best * stride + ch]) best = i;
  const a = arr[(best - 1) * stride + ch], b = arr[best * stride + ch], c = arr[(best + 1) * stride + ch];
  const den = a - 2 * b + c;
  return best + (den !== 0 ? (0.5 * (a - c)) / den : 0);
}

function record(name, measured, expected, tol, unit) {
  const ok = Math.abs(measured - expected) <= tol;
  results.push({ name, measured, expected, tol, unit, ok });
}

// 1. Grating equation: sin θ = λ / Λ for the first order.
function testGrating() {
  const W = 24, H = 18, cy = H / 2, gx = 4;
  const sim = makeSim(W, H, [500, 650]);
  const depth = 0.55 / (2 * (BK7.index(550) - 1));
  sim.add(grating(BK7, { x: gx, y: cy, period: 1.5, count: 11, depth, base: 0.6 }));
  sim.add(new GaussianBeam({ x: 2, y: cy, waist: 2.4, width: 14 }));
  runToSteadyState(sim, W);
  const px = 18, n = 721;
  const pr = sim.probe(px, 0, px, H, n);
  const dx = px - (gx + 0.3);
  [500, 650].forEach((nm, ch) => {
    const yPeak = (peak(pr.spectral, 2, ch, 40, Math.floor(n / 2) - 10) / (n - 1)) * H;
    const theta = (Math.atan2(cy - yPeak, dx) * 180) / Math.PI;
    record(`Grating 1st order, ${nm} nm`, theta, (Math.asin(nm / 1000 / 1.5) * 180) / Math.PI, 0.8, '°');
  });
  sim.destroy();
}

// 2. Snell's law at a vacuum/BK7 interface.
function testSnell() {
  const W = 24, H = 18, x0 = 9;
  const sim = makeSim(W, H, [550]);
  sim.add(new Rect(BK7, { x: x0 + 10, y: H / 2, width: 20, height: H + 4 }));
  const inc = 30;
  // aim the beam at (x0, 6)
  const sx = 2.5, sy = 6 - Math.tan((inc * Math.PI) / 180) * (x0 - sx);
  sim.add(new GaussianBeam({ x: sx, y: sy, angle: inc, waist: 1.4 }));
  runToSteadyState(sim, W);
  const n = 721;
  const ys = [13, 19].map((px) => {
    const pr = sim.probe(px, 0, px, H, n);
    return (peak(pr.spectral, 1, 0, 20, n - 20) / (n - 1)) * H;
  });
  const theta = (Math.atan2(ys[1] - ys[0], 6) * 180) / Math.PI;
  const nGlass = BK7.index(550);
  record("Snell's law refraction angle (30° in)", theta, (Math.asin(Math.sin((inc * Math.PI) / 180) / nGlass) * 180) / Math.PI, 0.7, '°');
  sim.destroy();
}

// Reflection coefficient from the standing-wave ratio in front of an interface.
// I(x) = 1 + r² + 2r cos(2kx + φ): take the Fourier component at 2k over a
// whole number of half wavelengths, so slow ripples from beam edges drop out.
function standingWaveR(sim, x0, lambdaUm, y, halfWaves = 16) {
  const len = (halfWaves * lambdaUm) / 2;
  const n = halfWaves * 40;
  const pr = sim.probe(x0, y, x0 + len, y, n + 1);
  const k2 = (4 * Math.PI) / lambdaUm;
  let re = 0, im = 0, mean = 0;
  for (let i = 0; i < n; i++) {
    const x = (i / n) * len, v = pr.spectral[i];
    re += v * Math.cos(k2 * x); im += v * Math.sin(k2 * x); mean += v;
  }
  const q = (2 * Math.hypot(re, im)) / mean;
  return q < 1e-9 ? 0 : (1 - Math.sqrt(Math.max(0, 1 - q * q))) / q;
}

// 3. Fresnel reflection at normal incidence: r = (n − 1) / (n + 1).
function testFresnel() {
  const W = 20, H = 10;
  const sim = makeSim(W, H, [550]);
  sim.add(new Rect(BK7, { x: 12 + 10, y: H / 2, width: 20, height: H + 4 }));
  sim.add(new PlaneWave({ x: 2, y: H / 2, width: H + 4 }));
  runToSteadyState(sim, 2 * W);
  const r = standingWaveR(sim, 4.5, 0.55, H / 2);
  const n = BK7.index(550);
  record('Fresnel amplitude reflection, normal incidence', r, (n - 1) / (n + 1), 0.01, '');
  sim.destroy();
}

// 4. Absorbing boundary (PML) reflection at normal incidence.
function testPML() {
  const W = 20, H = 10;
  const sim = makeSim(W, H, [550]);
  sim.add(new PlaneWave({ x: 2, y: H / 2, width: H + 4 }));
  runToSteadyState(sim, 2 * W);
  const r = standingWaveR(sim, 8, 0.55, H / 2);
  record('Boundary (PML) amplitude reflection', r, 0, 0.005, '');
  sim.destroy();
}

const out = document.getElementById('out');
const t0 = performance.now();
for (const t of [testGrating, testSnell, testFresnel, testPML]) {
  try { t(); } catch (e) { results.push({ name: t.name, error: e.message, ok: false }); }
}
const fmt = (v, u) => (u === '°' ? v.toFixed(2) + '°' : v.toFixed(4));
out.innerHTML = `<table><tr><th>Check</th><th>Measured</th><th>Theory</th><th>Tolerance</th><th></th></tr>${results
  .map((r) => r.error
    ? `<tr><td>${r.name}</td><td colspan=3>${r.error}</td><td class=bad>ERROR</td></tr>`
    : `<tr><td>${r.name}</td><td>${fmt(r.measured, r.unit)}</td><td>${fmt(r.expected, r.unit)}</td><td>±${fmt(r.tol, r.unit)}</td><td class=${r.ok ? 'ok' : 'bad'}>${r.ok ? 'PASS' : 'FAIL'}</td></tr>`)
  .join('')}</table><p>${results.filter((r) => r.ok).length}/${results.length} passed in ${((performance.now() - t0) / 1000).toFixed(1)} s</p>`;
window.verifyResults = results;
