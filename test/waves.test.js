import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lightFrame, fftPlan } from '../src/caustics/waves.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

test('light frame is orthonormal, with e1 horizontal', () => {
  for (const d of [[0.3, -0.8, 0.52], [0, -1, 0], [-0.9, -0.2, 0.39], [0.1, -0.3, -0.95]]) {
    const l = Math.hypot(...d);
    const dir = d.map((v) => v / l);
    const { e1, e2 } = lightFrame(dir);
    for (const [a, b, want] of [[e1, e1, 1], [e2, e2, 1], [e1, e2, 0], [e1, dir, 0], [e2, dir, 0]]) {
      assert.ok(Math.abs(dot(a, b) - want) < 1e-9, `frame for ${dir}`);
    }
    assert.equal(e1[1], 0);
  }
});

// The shader's FFT stage (waves.js, fftGLSL `stage`): Stockham decimation in time,
// radix R on both axes at once. Output j of a stage of span Ns reads the R inputs
// e + m * N/R with e = (j / Ns) * Ns/R + j % (Ns/R), twiddled by exp(i m 2pi (j % Ns) / Ns).
function fftStage(src, N, R, Ns, sign) {
  const np = Ns / R, out = [];
  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const tw = (j, m) => { const a = (sign * 2 * Math.PI * m * (j % Ns)) / Ns; return [Math.cos(a), Math.sin(a)]; };
  for (let jz = 0; jz < N; jz++) for (let jx = 0; jx < N; jx++) {
    const ex = Math.floor(jx / Ns) * np + (jx % np), ez = Math.floor(jz / Ns) * np + (jz % np);
    let acc = [0, 0];
    for (let mz = 0; mz < R; mz++) for (let mx = 0; mx < R; mx++) {
      const t = mul(mul(tw(jx, mx), tw(jz, mz)), src[(ez + (mz * N) / R) * N + ex + (mx * N) / R]);
      acc = [acc[0] + t[0], acc[1] + t[1]];
    }
    out.push(acc);
  }
  return out;
}
const fft2 = (a, N, plan, sign) => { let Ns = 1; for (const R of plan) a = fftStage(a, N, R, (Ns *= R), sign); return a; };

test('FFT plans: even radices up to the limit', () => {
  assert.deepEqual(fftPlan(512, 3), [8, 8, 8]);
  assert.deepEqual(fftPlan(1024, 3), [8, 8, 4, 4]);
  assert.deepEqual(fftPlan(256, 3), [8, 8, 4]);
  assert.deepEqual(fftPlan(512, 1), [2, 2, 2, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(fftPlan(512, 2), [4, 4, 4, 4, 2]);
});

test('2D FFT stages match a direct DFT and invert, for every radix plan', () => {
  const N = 16;
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const data = Array.from({ length: N * N }, () => [rnd(), rnd()]);
  const ref = [];
  for (let kz = 0; kz < N; kz++) for (let kx = 0; kx < N; kx++) {
    let re = 0, im = 0;
    for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
      const t = (-2 * Math.PI * (kx * x + kz * z)) / N, [dr, di] = data[z * N + x];
      re += dr * Math.cos(t) - di * Math.sin(t);
      im += dr * Math.sin(t) + di * Math.cos(t);
    }
    ref.push([re, im]);
  }
  for (const plan of [[2, 2, 2, 2], [4, 4], [8, 2], [2, 8], fftPlan(N, 3)]) {
    const a = fft2(data, N, plan, -1);
    const err = Math.max(...a.map((v, i) => Math.hypot(v[0] - ref[i][0], v[1] - ref[i][1])));
    assert.ok(err < 1e-9, `forward error ${err} for ${plan}`);
    const b = fft2(a, N, plan, 1);
    const back = Math.max(...b.map((v, i) => Math.hypot(v[0] / (N * N) - data[i][0], v[1] / (N * N) - data[i][1])));
    assert.ok(back < 1e-12, `round trip error ${back} for ${plan}`);
  }
});
