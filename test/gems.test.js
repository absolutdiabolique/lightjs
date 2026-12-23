import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gem } from '../src/caustics/primitives.js';

test('round brilliant: ideal proportions, rests on the floor', () => {
  // table down: the box spans the gem's whole depth
  const e = new Gem({ center: [0, 0], size: 1, rotation: [180, 0, 0] }).encode();
  assert.ok(Math.abs(e.box[1]) < 1e-9, 'touches the floor');
  const depth = e.box[4] - e.box[1], diameter = e.box[3] - e.box[0];
  assert.ok(Math.abs(diameter - 2) < 0.01, `diameter ${diameter}`);
  // ideal brilliant: about 59-62 % deep
  assert.ok(depth / diameter > 0.58 && depth / diameter < 0.63, `depth ${depth / diameter}`);
  // default pose: lying on a pavilion main, centre at that facet's distance
  const s = new Gem({ center: [0, 0], size: 0.5 }).encode();
  assert.ok(Math.abs(s.box[1]) < 1e-9);
  assert.ok(Math.abs(s.A[1] - 0.5 * (Math.sin(40.75 * Math.PI / 180) + Math.cos(40.75 * Math.PI / 180) * 0.02)) < 1e-6);
});

test('emerald cut: 1.45 : 1 outline, keel below', () => {
  const e = new Gem({ center: [0, 0], size: 1, cut: 'emerald', rotation: [0, 0, 0], }).encode();
  const len = e.box[3] - e.box[0], wid = e.box[5] - e.box[2];
  assert.ok(Math.abs(len / wid - 1.45) < 0.01, `ratio ${len / wid}`);
  assert.ok(Math.abs(e.box[1]) < 1e-9);
});
