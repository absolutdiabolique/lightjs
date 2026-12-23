import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lightFrame } from '../src/caustics/waves.js';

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

// The shader's FFT pass (waves.js, fftGLSL): Stockham radix-2 on both axes at once.
// Output j of a pass of span Ns reads e = (j / Ns) * Ns/2 + j % (Ns/2) and e + N/2.
function fftPass(src, N, Ns, sign) {
  const h = Ns / 2, out = [];
  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  for (let jz = 0; jz < N; jz++) for (let jx = 0; jx < N; jx++) {
    const ex = Math.floor(jx / Ns) * h + (jx % h), ez = Math.floor(jz / Ns) * h + (jz % h);
    const ax = (sign * 2 * Math.PI * (jx % Ns)) / Ns, az = (sign * 2 * Math.PI * (jz % Ns)) / Ns;
    const tx = [Math.cos(ax), Math.sin(ax)], tz = [Math.cos(az), Math.sin(az)];
    const f = (x, z) => src[z * N + x];
    const terms = [f(ex, ez), mul(tx, f(ex + N / 2, ez)), mul(tz, f(ex, ez + N / 2)), mul(mul(tx, tz), f(ex + N / 2, ez + N / 2))];
    out.push(terms.reduce((s, t) => [s[0] + t[0], s[1] + t[1]], [0, 0]));
  }
  return out;
}

test('2D FFT passes match a direct DFT and invert', () => {
  const N = 16;
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const data = Array.from({ length: N * N }, () => [rnd(), rnd()]);
  let a = data;
  for (let Ns = 2; Ns <= N; Ns *= 2) a = fftPass(a, N, Ns, -1);
  let err = 0;
  for (let kz = 0; kz < N; kz++) for (let kx = 0; kx < N; kx++) {
    let re = 0, im = 0;
    for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
      const t = (-2 * Math.PI * (kx * x + kz * z)) / N, [dr, di] = data[z * N + x];
      re += dr * Math.cos(t) - di * Math.sin(t);
      im += dr * Math.sin(t) + di * Math.cos(t);
    }
    err = Math.max(err, Math.hypot(re - a[kz * N + kx][0], im - a[kz * N + kx][1]));
  }
  assert.ok(err < 1e-9, `forward error ${err}`);
  let b = a;
  for (let Ns = 2; Ns <= N; Ns *= 2) b = fftPass(b, N, Ns, 1);
  const back = Math.max(...b.map((v, i) => Math.hypot(v[0] / (N * N) - data[i][0], v[1] / (N * N) - data[i][1])));
  assert.ok(back < 1e-12, `round trip error ${back}`);
});
