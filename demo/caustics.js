import { CausticRenderer, Drop, Sphere, RoundBox, Prism, Torus, RippleSlab, CutGlass, Goblet, GlassFruit, Glasses } from '../src/index.js';

const $ = (id) => document.getElementById(id);

let r;
try {
  r = new CausticRenderer($('view'));
} catch (e) {
  document.body.insertAdjacentHTML('beforeend', `<div class="error">${e.message}</div>`);
  throw e;
}

const presets = {
  drops: {
    prims: () => [
      new Drop({ top: [-2.0, 6.0, -2.4], tip: [-1.1, 0.35, 0.2], r1: 1.0, r2: 0.12, bend: [0.6, -0.2, 0.4], wobble: 0.07 }),
      new Drop({ top: [0.9, 6.0, -2.8], tip: [0.45, 0.03, -0.2], r1: 1.05, r2: 0.06, bend: [-0.6, -0.2, 0.5], wobble: 0.06 }),
      new Drop({ top: [3.3, 6.0, -3.2], tip: [2.5, 0.8, -1.1], r1: 0.85, r2: 0.1, bend: [0.5, -0.2, 0.4], wobble: 0.06 }),
      new Drop({ top: [-3.9, 0.66, -1.2], tip: [-1.9, 0.14, 1.4], r1: 0.66, r2: 0.12, bend: [0.5, 0.15, 0], wobble: 0.05 }),
      new Drop({ top: [3.6, 0.6, 0.2], tip: [1.4, 0.13, 1.6], r1: 0.6, r2: 0.1, bend: [-0.3, 0.12, 0.4], wobble: 0.05 }),
    ],
    camera: { target: [0.3, 1.0, 0.4], yaw: -6, pitch: 13, distance: 7, fov: 42 },
    light: [30, -20], dispersion: 5, spot: [0, 1.2, 5.5], aperture: 0.06, floorTone: 0.13, intensity: 2.0,
    color: [1.0, 0.84, 0.64],
  },
  orbs: {
    prims: () => [
      new Sphere({ center: [-1.8, 0.9, 0], radius: 0.9 }),
      new Sphere({ center: [0.6, 0.6, 0.9], radius: 0.6 }),
      new Sphere({ center: [1.9, 1.1, -1.3], radius: 1.1 }),
      new Sphere({ center: [-0.2, 0.35, -1.5], radius: 0.35 }),
    ],
    camera: { target: [0, 0.6, 0.8], yaw: 8, pitch: 16, distance: 7.5, fov: 40 },
    light: [32, -15], dispersion: 4, spot: [0, 2.5, 7], aperture: 0.05,
  },
  prism: {
    // raised and turned close to minimum deviation, so light passes through both slanted faces
    prims: () => [new Prism({ center: [0, 1.5, 0], size: 1.6, length: 4.5, round: 0.03, rotation: [0, 0, -34] })],
    camera: { target: [1.2, 0.6, 0.3], yaw: 38, pitch: 24, distance: 9, fov: 40 },
    light: [15, 90], dispersion: 6, spot: [1.5, 0, 6], aperture: 0.04,
  },
  ripple: {
    prims: () => [new RippleSlab({ center: [0, 2.2, 0], size: [10, 0.35, 10], amplitude: 0.07, frequency: 2.1 })],
    camera: { target: [0, 0.4, 0], yaw: 10, pitch: 7, distance: 7.5, fov: 46 },
    light: [70, 15], dispersion: 4, spot: [0, 0.5, 6], aperture: 0.04,
  },
  tumbler: {
    // pressed-glass tumbler with a diamond pattern; a tight caustic region puts more photons on its facets
    prims: () => [new CutGlass({ center: [0, 0, 0], height: 2.6, radius: 1.0, flare: 1.12, cells: 22 })],
    camera: { target: [0, 0.95, 1.1], yaw: 6, pitch: 19, distance: 7.6, fov: 38 },
    light: [46, -12], dispersion: 4, spot: [0, 1.2, 5.5], aperture: 0.05, region: [-4, -3.5, 8, 9],
  },
  stilllife: {
    // ten pieces of glass whose light crosses: a wine glass, the cut tumbler, a prism, a ring, two marbles, a cube and glass fruit
    prims: () => [
      new Goblet({ center: [-1.25, 0, -1.1], height: 3.0, bowlRadius: 0.82, bowlDepth: 1.0 }),
      new CutGlass({ center: [1.3, 0, -1.25], height: 2.1, radius: 0.8, flare: 1.1, cells: 20 }),
      new Prism({ center: [0.05, 0.3, 1.15], size: 0.6, length: 1.4, round: 0.02, rotation: [0, 64, 0] }),
      new Torus({ center: [-2.35, 0.16, 0.5], radius: 0.48, tube: 0.16 }),
      new Sphere({ center: [-1.2, 0.4, 2.0], radius: 0.4 }),
      new Sphere({ center: [2.45, 0.28, 0.3], radius: 0.28 }),
      new RoundBox({ center: [1.75, 0.32, 1.75], size: [0.64, 0.64, 0.64], round: 0.07, rotation: [0, 33, 0] }),
      new GlassFruit({ kind: 'pear', center: [0.1, 0.6, -0.4], size: 0.48, rotation: [0, 40, 6] }),
      new GlassFruit({ kind: 'apple', center: [-2.85, 0.5, -0.55], size: 0.56, rotation: [0, -30, 0] }),
      new GlassFruit({ kind: 'apple', center: [0.55, 0.41, 2.35], size: 0.44, rotation: [28, 0, -68] }),
    ],
    camera: { target: [0, 0.75, 0.45], yaw: 3, pitch: 19, distance: 9.4, fov: 40 },
    light: [34, -25], dispersion: 5, spot: [0, 1.4, 6], aperture: 0.045, region: [-6, -4.5, 12, 11],
  },
  torus: {
    prims: () => [
      new Torus({ center: [0, 0.36, 0], radius: 1.5, tube: 0.36 }),
      new Sphere({ center: [0, 0.5, 0], radius: 0.5 }),
    ],
    camera: { target: [0, 0.4, 0.6], yaw: 0, pitch: 20, distance: 7, fov: 40 },
    light: [30, 0], dispersion: 4, spot: [0, 2, 7], aperture: 0.05,
  },
};

let current;
function loadPreset(name) {
  const p = presets[name];
  current = p;
  r.clear();
  r.add(p.prims());
  r.camera = structuredClone(p.camera);
  r.spot = p.spot;
  r.floorTone = p.floorTone ?? 0.22;
  r.lightIntensity = p.intensity ?? 1.6;
  r.lightColor = p.color ?? [1, 0.93, 0.85];
  r.region = p.region ?? [-8, -6, 16, 16];
  r.reset();
  $('elev').value = p.light[0];
  $('azim').value = p.light[1];
  $('disp').value = p.dispersion;
  $('aperture').value = p.aperture;
  $('focus').value = 0;
  baseAzimuth = p.light[1];
  apply();
}

let baseAzimuth = 10;
function apply() {
  r.glass = Glasses[$('glass').value];
  r.dispersionScale = Number($('disp').value);
  r.lightElevation = Number($('elev').value);
  baseAzimuth = Number($('azim').value);
  if (!r.animated) r.lightAzimuth = baseAzimuth;
  r.lightSize = Number($('lsize').value);
  r.floorGloss = Number($('gloss').value);
  r.aperture = Number($('aperture').value);
  r.focusOffset = Number($('focus').value);
  r.exposure = 2 ** Number($('exposure').value);
  r.bloom = Number($('bloom').value);
  r.grain = Number($('grain').value);
  r.renderScale = Number($('quality').value);
  r.targetFps = Number($('budget').value);
  r.denoise = $('denoise').value;
  r.transport = $('engine').value;
  r.waveScale = Number($('wave').value);
  $('waveField').hidden = r.transport !== 'waves';
  $('waveOut').textContent = r.waveScale === 1 ? 'auto' : `×${r.waveScale.toFixed(1)}`;
  document.querySelector('.title div').firstChild.textContent = r.transport === 'waves'
    ? 'spectral wave optics + path-traced glass · ' : 'spectral photon tracing + path-traced glass · ';
  $('dispOut').textContent = r.dispersionScale === 1 ? 'real' : r.dispersionScale === 0 ? 'off' : `×${r.dispersionScale}`;
  $('elevOut').textContent = `${r.lightElevation}°`;
  $('azimOut').textContent = `${baseAzimuth}°`;
  $('lsizeOut').textContent = r.lightSize === 0 ? 'point' : `${r.lightSize}°`;
  $('glossOut').textContent = r.floorGloss === 0 ? 'matte' : r.floorGloss.toFixed(2);
  $('apOut').textContent = r.aperture.toFixed(3);
  $('focusOut').textContent = (r.focusOffset >= 0 ? '+' : '') + r.focusOffset.toFixed(2);
  $('expOut').textContent = `${Number($('exposure').value) >= 0 ? '+' : ''}${Number($('exposure').value).toFixed(1)} EV`;
  $('bloomOut').textContent = r.bloom.toFixed(2);
  $('grainOut').textContent = r.grain.toFixed(3);
  $('qualOut').textContent = `${r.renderScale.toFixed(1)}×`;
}

$('scene').addEventListener('change', (e) => loadPreset(e.target.value));
for (const el of document.querySelectorAll('aside input[type=range], aside select:not(#scene)')) {
  el.addEventListener('input', apply);
}
$('animate').addEventListener('change', (e) => { r.animated = e.target.checked; apply(); });
$('uncapped').addEventListener('change', (e) => { r.uncapped = e.target.checked; });
$('collapse').addEventListener('click', () => {
  const c = $('panel').classList.toggle('collapsed');
  $('collapse').textContent = c ? '+' : '–';
});

// animation: sweep the light, ripple the water
r.onBeforeFrame = (t) => {
  if (!r.animated) return;
  r.lightAzimuth = baseAzimuth + 14 * Math.sin(t * 0.35);
  for (const p of r.primitives) if (p instanceof RippleSlab) p.phase = t * 0.9;
};

// orbit camera
const canvas = $('view');
let dragging = null;
canvas.addEventListener('pointerdown', (e) => {
  dragging = { x: e.clientX, y: e.clientY };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - dragging.x, dy = e.clientY - dragging.y;
  dragging = { x: e.clientX, y: e.clientY };
  r.camera = { ...r.camera, yaw: r.camera.yaw - dx * 0.25, pitch: Math.min(80, Math.max(2, r.camera.pitch + dy * 0.2)) };
});
canvas.addEventListener('pointerup', (e) => { dragging = null; canvas.releasePointerCapture(e.pointerId); });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  r.camera = { ...r.camera, distance: Math.min(20, Math.max(2.5, r.camera.distance * Math.exp(e.deltaY * 0.001))) };
}, { passive: false });

let n = 0;
r.onFrame = () => {
  if (n++ % 10) return;
  const s = r.stats;
  const conv = r.animated ? 'live' : r.converged ? 'converged' : `${Math.floor(r.samples)} samples/px`;
  const fps = r.uncapped ? `${s.fps.toFixed(0)} fps (uncapped)` : `${s.fps.toFixed(0)} fps`;
  const sparse = s.divisor > 1 ? ` · tracing 1/${s.divisor * s.divisor} of pixels per frame` : '';
  const waves = r.transport === 'waves';
  const sliced = !waves && s.slices > 1 && r.causticFrames < r.causticPasses ? ` · photon pass over ${s.slices} frames` : '';
  const light = waves ? `wave propagations ${r.causticFrames}/${r.wavePasses}` : `caustic passes ${r.causticFrames}`;
  $('stats').textContent = `${fps} · ${s.width}×${s.height}${sparse}${sliced} · ${conv} · ${light}`;
};

window.caustics = r;
loadPreset('drops');
r.start();
