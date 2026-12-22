import {
  LightSim, PlaneWave, GaussianBeam, Rect, Circle, lens, prism, grating, slits,
  Glasses, Metal, visibleSpectrum, wavelengthToRGB,
} from '../src/index.js';

const W = 28, H = 15.75, EDGE = 1.2, CY = H / 2;
const $ = (id) => document.getElementById(id);

let sim;
try {
  sim = new LightSim($('sim'), { width: W, height: H, resolution: 40, absorbingLayer: EDGE, stepsPerFrame: 12 });
} catch (e) {
  document.body.innerHTML = `<div class="error">${e.message}</div>`;
  throw e;
}

const state = {
  scene: 'grating',
  glass: Glasses.BK7,
  emission: 'cw',
  screenX: 25,
  exposureEV: 0,
  presetExposure: 1,
};

// ----------------------------------------------------------------- scenes
// Each preset returns the shapes, sources and suggested settings.

const presets = {
  grating: (g) => {
    const depth = 0.55 / (2 * (g.index(550) - 1)); // half-wave phase step at 550 nm
    return {
      shapes: [grating(g, { x: 5, y: CY, period: 1.5, count: 9, depth, duty: 0.5, base: 0.6 })],
      sources: [new GaussianBeam({ x: 2.2, y: CY, waist: 2.4, width: 12 })],
      screenX: 18, exposure: 1.4, dispersion: 1,
      note: `<b>Binary phase grating.</b> Ridges of glass delay the light by half a wave, so the straight-through
        beam cancels and the light splits into ±1 diffraction orders at sin θ = λ / 1.5 µm. Blue bends less than red,
        so white light fans out into spectra — purely from diffraction, no dispersion needed.`,
    };
  },
  lens: (g) => ({
    shapes: [lens(g, { x: 8, y: CY, diameter: 11, r1: 12, r2: 12 })],
    sources: [new PlaneWave({ x: 2.2, y: CY, width: 10.5 })],
    screenX: 19.6, exposure: 0.7, dispersion: 1,
    note: `<b>Biconvex lens.</b> The focus is not a point but a diffraction-limited spot with side lobes, and the
      plane-wave edges spill around the rim. Raise the dispersion to see axial chromatic aberration: blue focuses
      closer than red.`,
  }),
  prism: (g) => ({
    shapes: [prism(g, { x: 12.5, y: 7.2, size: 8.5 })],
    sources: [new GaussianBeam({ x: 2.6, y: 10.2, angle: -21, waist: 1.6 })],
    screenX: 25.5, exposure: 1.2, dispersion: 8,
    note: `<b>Dispersive prism.</b> Glass is slower for blue light than red (here n is exaggerated 8× so the
      spread is visible across a 28 µm window). The narrow beam also diffracts as it travels, which blurs the
      spectrum — the trade-off every spectrometer designer faces.`,
  }),
  slits: (g) => ({
    shapes: [
      slits(Metal, { x: 7, y: CY, count: 2, width: 0.5, separation: 3, length: H + 2, thickness: 0.3 }),
      new Rect(g, { x: 7.65, y: CY - 1.5, width: 0.8, height: 1.6, name: 'plate' }),
    ],
    sources: [new PlaneWave({ x: 2.2, y: CY, width: 13.5 })],
    screenX: 25.5, exposure: 5, dispersion: 1,
    note: `<b>Young's double slit with a glass plate.</b> The 0.8 µm plate over the top slit adds an optical
      delay of (n − 1)·t ≈ 0.4 µm, shifting the white central fringe upwards and recolouring the rest. Drag the
      plate away to see the symmetric pattern return.`,
  }),
  rod: (g) => ({
    shapes: [new Circle(g, { x: 9, y: CY, radius: 2.5 })],
    sources: [new PlaneWave({ x: 2.2, y: CY, width: 13 })],
    screenX: 12.8, exposure: 0.8, dispersion: 1,
    note: `<b>Glass rod.</b> A wavelength-scale cylinder focuses light into a narrow, intense "photonic nanojet"
      just behind it, flanked by interference between the refracted and diffracted waves.`,
  }),
  guide: (g) => {
    const len = 18, ang = 6, cx = 16, cy = CY;
    const ex = cx - (len / 2) * Math.cos((ang * Math.PI) / 180);
    const ey = cy - (len / 2) * Math.sin((ang * Math.PI) / 180);
    const beamAng = 16, sx = 3.2;
    const sy = ey - Math.tan((beamAng * Math.PI) / 180) * (ex - sx);
    return {
      shapes: [new Rect(g, { x: cx, y: cy, width: len, height: 2, angle: ang })],
      sources: [new GaussianBeam({ x: sx, y: sy, angle: beamAng, waist: 0.7 })],
      screenX: 26, exposure: 1.2, dispersion: 1,
      note: `<b>Slab waveguide.</b> Light entering the glass at a shallow angle is trapped by total internal
        reflection. The bouncing rays interfere into guided modes, which beat against each other along the guide.`,
    };
  },
};

function loadScene(name, keepSettings = false) {
  state.scene = name;
  const p = presets[name](state.glass);
  sim.clear();
  sim.add(...p.shapes, ...p.sources);
  state.screenX = p.screenX;
  state.presetExposure = p.exposure;
  if (!keepSettings) {
    $('disp').value = p.dispersion;
    state.exposureEV = 0;
    $('exposure').value = 0;
  }
  applyEmission();
  applyControls();
  $('note').innerHTML = p.note;
  sim.reset();
}

// --------------------------------------------------------------- controls

function wavelengthsForLight() {
  const v = $('light').value;
  if (v === 'mono') return [Number($('lambda').value)];
  return visibleSpectrum(Number(v));
}

function applyLight() {
  $('monoField').hidden = $('light').value !== 'mono';
  sim.setWavelengths(wavelengthsForLight());
  updateInfo();
}

function applyEmission() {
  for (const s of sim.sources) {
    s.pulse = state.emission === 'pulse' ? { duration: 2.5, delay: 7, repeat: 36 } : null;
  }
}

function applyControls() {
  sim.dispersionScale = Number($('disp').value);
  $('dispOut').textContent = sim.dispersionScale === 1 ? 'real' : `×${sim.dispersionScale} exaggerated`;
  state.exposureEV = Number($('exposure').value);
  const isMono = $('light').value === 'mono';
  sim.exposure = state.presetExposure * 2 ** state.exposureEV * (isMono ? 1.6 : 1);
  $('expOut').textContent = `${state.exposureEV >= 0 ? '+' : ''}${state.exposureEV.toFixed(1)} EV`;
  sim.stepsPerFrame = Number($('speed').value);
  $('speedOut').textContent = sim.stepsPerFrame;
  $('lambdaOut').textContent = `${$('lambda').value} nm`;
  updateInfo();
}

function segmented(id, onChange) {
  const el = $(id);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    el.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    onChange(b.dataset.v);
  });
}

function setSegment(id, v) {
  $(id).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === v));
}

$('scene').addEventListener('change', (e) => loadScene(e.target.value));
$('glass').addEventListener('change', (e) => {
  state.glass = Glasses[e.target.value];
  // keep current object placement: only swap the material on glass shapes
  for (const s of sim.shapes) if (!(s.material?.conductor)) s.material = state.glass;
  if (state.scene === 'grating') loadScene('grating', true); // depth depends on the index
  updateInfo();
});
$('light').addEventListener('change', () => { applyLight(); applyControls(); });
$('lambda').addEventListener('input', () => { applyLight(); applyControls(); });
for (const id of ['disp', 'exposure', 'speed']) $(id).addEventListener('input', applyControls);
segmented('view', (v) => { sim.view = v; });
segmented('emission', (v) => {
  state.emission = v;
  applyEmission();
  sim.reset();
  sim.view = v === 'pulse' ? 'waves' : 'intensity';
  setSegment('view', sim.view);
});
$('pause').addEventListener('click', () => {
  sim.paused = !sim.paused;
  $('pause').textContent = sim.paused ? 'Play' : 'Pause';
});
$('reset').addEventListener('click', () => loadScene(state.scene, true));

function updateInfo() {
  const g = state.glass;
  const rows = sim.wavelengths.map((nm) => {
    const c = wavelengthToRGB(nm).map((v) => Math.round(255 * Math.pow(v, 1 / 2.2)));
    return `<tr><td><span class="swatch" style="background:rgb(${c})"></span>${Math.round(nm)} nm</td>
      <td>n = ${sim.effectiveIndex(g, nm).toFixed(4)}</td></tr>`;
  });
  const cells = (sim.nx * sim.ny / 1e6).toFixed(2);
  $('info').innerHTML = `
    <div style="margin-bottom:6px">${g.name} · Abbe ${g.abbe.toFixed(1)}</div>
    <table>${rows.join('')}</table>
    <div style="margin-top:8px">Grid ${sim.nx}×${sim.ny} (${cells} M cells) · ${sim.resolution} cells/µm ·
    Δt = ${(sim.dt * 1000).toFixed(1)} as</div>`;
}

// ------------------------------------------------------------ interaction

const overlay = $('overlay');
const octx = overlay.getContext('2d');
let hover = null;   // { kind: 'shape'|'source'|'screen', item }
let drag = null;

function hitTest(x, y) {
  const tol = 0.45;
  if (Math.abs(x - state.screenX) < tol) return { kind: 'screen' };
  for (const s of sim.sources) if (Math.hypot(x - s.x, y - s.y) < 0.8) return { kind: 'source', item: s };
  const shape = sim.shapeAt(x, y);
  if (shape) return { kind: 'shape', item: shape };
  return null;
}

overlay.addEventListener('pointermove', (e) => {
  const [x, y] = sim.clientToSim(e.clientX, e.clientY);
  if (drag) {
    const dx = x - drag.x, dy = y - drag.y;
    drag.x = x; drag.y = y;
    if (drag.kind === 'screen') state.screenX = Math.min(W - EDGE, Math.max(EDGE, state.screenX + dx));
    else {
      drag.item.x += dx;
      drag.item.y += dy;
    }
    return;
  }
  hover = hitTest(x, y);
  overlay.style.cursor = !hover ? 'default' : hover.kind === 'screen' ? 'ew-resize' : 'grab';
});

overlay.addEventListener('pointerdown', (e) => {
  const [x, y] = sim.clientToSim(e.clientX, e.clientY);
  const h = hitTest(x, y);
  if (!h) return;
  drag = { ...h, x, y };
  overlay.setPointerCapture(e.pointerId);
  overlay.style.cursor = h.kind === 'screen' ? 'ew-resize' : 'grabbing';
});

overlay.addEventListener('pointerup', (e) => {
  drag = null;
  overlay.releasePointerCapture(e.pointerId);
});

overlay.addEventListener('wheel', (e) => {
  const [x, y] = sim.clientToSim(e.clientX, e.clientY);
  const h = hitTest(x, y);
  if (!h || h.kind === 'screen') return;
  e.preventDefault();
  const delta = Math.sign(e.deltaY) * (e.shiftKey ? 0.5 : 2);
  h.item.angle = (h.item.angle ?? 0) + delta;
}, { passive: false });

function toPx(x, y) {
  return [(x / W) * overlay.width, (y / H) * overlay.height];
}

function drawOverlay() {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = Math.round(overlay.clientWidth * dpr), h = Math.round(overlay.clientHeight * dpr);
  if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
  octx.clearRect(0, 0, w, h);
  octx.lineWidth = 1.5 * dpr;

  // screen line
  const [sx] = toPx(state.screenX, 0);
  const active = hover?.kind === 'screen' || drag?.kind === 'screen';
  octx.strokeStyle = active ? 'rgba(160,220,255,0.9)' : 'rgba(160,200,230,0.35)';
  octx.setLineDash([6 * dpr, 6 * dpr]);
  octx.beginPath(); octx.moveTo(sx, 0); octx.lineTo(sx, h); octx.stroke();
  octx.setLineDash([]);

  // sources: a short bar with an arrow
  for (const s of sim.sources) {
    const [px, py] = toPx(s.x, s.y);
    const a = ((s.angle ?? 0) * Math.PI) / 180;
    const len = ((s.width ?? 1) / W) * w / 2;
    const isHot = hover?.item === s || drag?.item === s;
    octx.strokeStyle = isHot ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.45)';
    octx.beginPath();
    octx.moveTo(px + Math.sin(a) * len, py - Math.cos(a) * len);
    octx.lineTo(px - Math.sin(a) * len, py + Math.cos(a) * len);
    octx.stroke();
    const ah = 14 * dpr;
    const tx = px + Math.cos(a) * ah, ty = py + Math.sin(a) * ah;
    octx.beginPath();
    octx.moveTo(px, py); octx.lineTo(tx, ty);
    octx.moveTo(tx, ty); octx.lineTo(tx - Math.cos(a - 0.5) * 6 * dpr, ty - Math.sin(a - 0.5) * 6 * dpr);
    octx.moveTo(tx, ty); octx.lineTo(tx - Math.cos(a + 0.5) * 6 * dpr, ty - Math.sin(a + 0.5) * 6 * dpr);
    octx.stroke();
  }

  // hovered / dragged shape outline
  const target = drag?.kind === 'shape' ? drag.item : hover?.kind === 'shape' ? hover.item : null;
  if (target) {
    octx.strokeStyle = 'rgba(143,211,255,0.85)';
    for (const poly of target.outlines()) {
      octx.beginPath();
      poly.forEach(([x, y], i) => { const [px, py] = toPx(x, y); i ? octx.lineTo(px, py) : octx.moveTo(px, py); });
      octx.closePath();
      octx.stroke();
    }
  }
}

// ------------------------------------------------------------ screen plot

const pcan = $('profile');
const pctx = pcan.getContext('2d');
const aces = (x) => Math.min(1, Math.max(0, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)));
const srgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

function drawProfile() {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = Math.round(pcan.clientWidth * dpr), h = Math.round(pcan.clientHeight * dpr);
  if (pcan.width !== w || pcan.height !== h) { pcan.width = w; pcan.height = h; }
  const n = 256;
  const pr = sim.probe(state.screenX, 0, state.screenX, H, n);
  pctx.clearRect(0, 0, w, h);
  const strip = Math.round(w * 0.28);
  const rowH = h / n;
  for (let i = 0; i < n; i++) {
    const c = [0, 1, 2].map((k) => Math.round(255 * srgb(aces(Math.max(0, pr.rgb[i * 3 + k]) * sim.exposure))));
    pctx.fillStyle = `rgb(${c})`;
    pctx.fillRect(0, i * rowH, strip, rowH + 1);
  }
  let max = 1e-6;
  for (let i = 0; i < n; i++) max = Math.max(max, pr.luminance[i]);
  for (let i = 0; i < pr.spectral.length; i++) max = Math.max(max, pr.spectral[i] * 0.5);
  const x0 = strip + 6 * dpr, plotW = w - x0 - 4 * dpr;
  const nl = pr.wavelengths.length;
  pctx.lineWidth = 1 * dpr;
  for (let c = 0; c < nl; c++) {
    const col = wavelengthToRGB(pr.wavelengths[c]).map((v) => Math.round(255 * Math.pow(v, 1 / 2.2)));
    pctx.strokeStyle = `rgba(${col},0.55)`;
    pctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = x0 + Math.min(1, (pr.spectral[i * nl + c] * 0.5) / max) * plotW;
      i ? pctx.lineTo(x, (i + 0.5) * rowH) : pctx.moveTo(x, (i + 0.5) * rowH);
    }
    pctx.stroke();
  }
  pctx.strokeStyle = 'rgba(255,255,255,0.9)';
  pctx.lineWidth = 1.5 * dpr;
  pctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = x0 + Math.min(1, pr.luminance[i] / max) * plotW;
    i ? pctx.lineTo(x, (i + 0.5) * rowH) : pctx.moveTo(x, (i + 0.5) * rowH);
  }
  pctx.stroke();
}

// ------------------------------------------------------------------- loop

let frame = 0;
sim.onFrame = () => {
  drawOverlay();
  if (frame++ % 6 === 0) drawProfile();
  if (frame % 15 === 0) {
    const st = sim.stats;
    $('stats').textContent =
      `${st.fps.toFixed(0)} fps · ${(st.cellUpdatesPerSecond / 1e9).toFixed(2)} G cell·λ updates/s · t = ${sim.time.toFixed(0)} fs`;
  }
};

window.lightsim = sim; // for experimenting from the console
applyLight();
loadScene('grating');
sim.start();
