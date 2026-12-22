export { LightSim } from './LightSim.js';
export { Shape, Circle, Rect, Polygon, Group, lens, prism, grating, slits } from './shapes.js';
export { PlaneWave, GaussianBeam, PointSource } from './sources.js';
export {
  Material, dielectric, Vacuum, Air, BK7, FusedSilica, SF11, Water, Diamond, Metal, Absorber, Glasses,
} from './materials.js';
export { cieXYZ, wavelengthToRGB, spectralWeights, visibleSpectrum } from './color.js';
export { CausticRenderer } from './caustics/CausticRenderer.js';
export { Sphere, RoundBox, Drop, Prism, Torus, RippleSlab } from './caustics/primitives.js';
