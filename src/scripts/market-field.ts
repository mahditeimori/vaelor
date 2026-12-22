/**
 * Vaelor home hero — code-drawn "market field" rendered with Three.js.
 *
 * Layers, back to front:
 *   1. Horizon glow planes (violet core, amber floor wash)
 *   2. Thin orbital rings floating around the focal point
 *   3. Three receding rows of 3D candlesticks (InstancedMesh bodies + wicks)
 *   4. Luminous procedural grid floor (ShaderMaterial, GridHelper fallback)
 *   5. Drifting additive particle field
 *
 * Everything is transparent over the CSS stage background, parallaxes with the
 * pointer (or a slow autonomous drift on touch devices), eases on scroll via
 * the `--home-scroll` custom property and follows the site theme through the
 * `vaelor:themechange` window event.
 *
 * Lifecycle: mounted once, pauses offscreen / when the tab is hidden, renders
 * a single static frame under `prefers-reduced-motion`, degrades to a CSS
 * fallback when WebGL is unavailable and disposes everything on `pagehide`.
 */

type ThemeName = 'dark' | 'light';

interface Palette {
  fog: number;
  fogDensity: number;
  additive: boolean;
  upGold: number;
  upGreen: number;
  downViolet: number;
  downRose: number;
  gridA: number;
  gridB: number;
  gridC: number;
  gridOpacity: number;
  gridPulse: number;
  particles: [number, number, number];
  particleOpacity: number;
  ringGold: number;
  ringViolet: number;
  ringPale: number;
  ringOpacity: number;
  glowViolet: number;
  glowGold: number;
  glowVioletOpacity: number;
  glowGoldOpacity: number;
  helperOpacity: number;
}

interface RowDef {
  count: number;
  seed: number;
  z: number;
  spacing: number;
  xOffset: number;
  yBase: number;
  scale: number;
  bodyW: number;
  bodyD: number;
  vol: number;
  wickVol: number;
  drift: number;
  shape: (t: number) => number;
  parallax: number;
}

interface CandleRow {
  group: any;
  body: any;
  wick: any;
  kinds: Uint8Array;
  jitters: Float32Array;
  parallax: number;
}

interface RingHandle {
  mesh: any;
  mat: any;
  ax: number;
  ay: number;
  phase: number;
  speed: number;
  key: 'gold' | 'violet' | 'pale';
}

const PALETTES: Record<ThemeName, Palette> = {
  dark: {
    fog: 0x0a0a0f,
    fogDensity: 0.03,
    additive: true,
    upGold: 0xe2b45c,
    upGreen: 0x3ed598,
    downViolet: 0x7c5cff,
    downRose: 0xe0656b,
    gridA: 0x7c5cff,
    gridB: 0xc9a24b,
    gridC: 0x9b7bff,
    gridOpacity: 0.85,
    gridPulse: 0.55,
    particles: [0xf4d28a, 0x9c82ff, 0xe9e6ff],
    particleOpacity: 0.95,
    ringGold: 0xd9b25c,
    ringViolet: 0x8b6cff,
    ringPale: 0xcfc4ff,
    ringOpacity: 0.62,
    glowViolet: 0x6d4ae0,
    glowGold: 0xc9a24b,
    glowVioletOpacity: 0.55,
    glowGoldOpacity: 0.2,
    helperOpacity: 0.36,
  },
  light: {
    fog: 0xf6f4fb,
    fogDensity: 0.031,
    additive: false,
    upGold: 0xb98a2e,
    upGreen: 0x0b8a5f,
    downViolet: 0x6842e8,
    downRose: 0xc92d4c,
    gridA: 0x6842e8,
    gridB: 0xa17b26,
    gridC: 0x8f7bff,
    gridOpacity: 0.42,
    gridPulse: 0.66,
    particles: [0xa8781f, 0x6842e8, 0x6e6690],
    particleOpacity: 0.5,
    ringGold: 0xa57b26,
    ringViolet: 0x6842e8,
    ringPale: 0x8a80b5,
    ringOpacity: 0.42,
    glowViolet: 0xb9a4ff,
    glowGold: 0xe7cf9a,
    glowVioletOpacity: 0.5,
    glowGoldOpacity: 0.45,
    helperOpacity: 0.28,
  },
};

const ROW_DEFS: RowDef[] = [
  {
    count: 40,
    seed: 0x51a7e1,
    z: 4.6,
    spacing: 0.56,
    xOffset: -1.6,
    yBase: -1.66,
    scale: 0.74,
    bodyW: 0.2,
    bodyD: 0.2,
    vol: 0.72,
    wickVol: 0.62,
    drift: 0.028,
    shape: (t) => 0.55 + 1.2 * Math.pow(t, 1.65) + 0.28 * Math.sin(t * Math.PI * 2),
    parallax: 1.75,
  },
  {
    count: 44,
    seed: 0x2c4b9d,
    z: -1.4,
    spacing: 0.62,
    xOffset: 1.2,
    yBase: -1.66,
    scale: 0.9,
    bodyW: 0.24,
    bodyD: 0.22,
    vol: 0.6,
    wickVol: 0.56,
    drift: 0.024,
    shape: (t) => 0.85 + 0.72 * t + 0.55 * Math.sin(t * Math.PI),
    parallax: 1.05,
  },
  {
    count: 48,
    seed: 0x7f3c2a,
    z: -8.2,
    spacing: 0.66,
    xOffset: -0.8,
    yBase: -1.66,
    scale: 1.04,
    bodyW: 0.27,
    bodyD: 0.22,
    vol: 0.5,
    wickVol: 0.5,
    drift: 0.02,
    shape: (t) => 0.7 + 2.05 * Math.pow(Math.sin(t * Math.PI), 1.25) + 0.25 * t * t,
    parallax: 0.42,
  },
];

const GRID_VERTEX = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const GRID_FRAGMENT = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform float uPulse;
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uColorC;
varying vec3 vWorld;

float gridLines(vec2 coord, float width) {
  vec2 g = abs(fract(coord - 0.5) - 0.5) / fwidth(coord);
  return 1.0 - smoothstep(0.0, width, min(g.x, g.y));
}

void main() {
  vec2 p = vWorld.xz;
  float minor = gridLines(p * 0.5, 1.2);
  float major = gridLines(p * 0.1, 1.6);

  float wave = 0.5 + 0.5 * sin(-p.y * 0.32 + uTime * 0.85 + sin(p.x * 0.14 + uTime * 0.2) * 1.5);
  float pulse = mix(1.0 - uPulse, 1.0, wave * wave);

  float nearFade = 1.0 - smoothstep(20.0, 31.0, vWorld.z);
  float farFade = smoothstep(-62.0, -24.0, vWorld.z);
  float sideFade = 1.0 - smoothstep(18.0, 44.0, abs(p.x));
  float band = nearFade * farFade * sideFade;

  vec3 col = mix(uColorA, uColorB, clamp(0.5 + 0.5 * sin(p.y * 0.085 + p.x * 0.06 + 0.8), 0.0, 1.0));
  col = mix(col, uColorC, smoothstep(-42.0, -16.0, p.y) * 0.6);

  float lines = minor * 0.4 + major * 0.95;
  float crest = pow(wave, 7.0) * 0.16;
  float alpha = (lines * pulse + crest) * band * uOpacity;

  gl_FragColor = vec4(col * (0.72 + 0.5 * wave), alpha);
  #include <colorspace_fragment>
}
`;

const PARTICLE_VERTEX = /* glsl */ `
attribute vec3 aColor;
attribute float aSize;
attribute float aSeed;
uniform float uTime;
uniform float uPixelRatio;
uniform float uHeight;
uniform float uYMin;
uniform float uOpacity;
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec3 p = position;
  float travel = mod(p.y - uYMin + uTime * (0.15 + aSeed * 0.26), uHeight);
  p.y = uYMin + travel;
  p.x += sin(uTime * 0.22 + aSeed * 31.0) * 0.35;
  p.z += cos(uTime * 0.18 + aSeed * 17.0) * 0.28;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float h = travel / uHeight;
  vAlpha = smoothstep(0.0, 0.08, h) * (1.0 - smoothstep(0.84, 1.0, h)) * uOpacity;
  vColor = aColor;
  gl_PointSize = aSize * uPixelRatio * clamp(22.0 / max(4.0, -mv.z), 0.5, 1.9);
}
`;

const PARTICLE_FRAGMENT = /* glsl */ `
varying vec3 vColor;
varying float vAlpha;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float core = 1.0 - smoothstep(0.0, 0.5, d);
  float a = pow(core, 2.6) * vAlpha;
  gl_FragColor = vec4(vColor, a);
  #include <colorspace_fragment>
}
`;

/** Small deterministic PRNG so the market field is identical on every load. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Mount the WebGL market field into `canvas`.
 * Idempotent; safe to call when WebGL or `three` is unavailable.
 */
export function mountMarketField(canvas: HTMLCanvasElement | null): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!canvas || canvas.dataset.mounted === '1') return;
  canvas.dataset.mounted = '1';

  // pagehide disposes the scene; re-arm if the page is restored from bfcache.
  if (canvas.dataset.bfcacheArmed !== '1') {
    canvas.dataset.bfcacheArmed = '1';
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) mountMarketField(canvas);
    });
  }

  const stage = canvas.parentElement;
  const fail = (): void => {
    stage?.classList.add('is-fallback');
  };

  void (async () => {
    let T: any;
    try {
      // three 0.186 ships without bundled type declarations and @types/three
      // is not part of the dependency tree, so the module is loaded lazily.
      // @ts-ignore -- untyped dynamic import; Vite still bundles it statically.
      T = await import('three');
    } catch (error) {
      fail();
      console.warn('[market-field] three failed to load', error);
      return;
    }

    try {
      initField(T, canvas, stage, fail);
    } catch (error) {
      fail();
      console.warn('[market-field] initialisation failed', error);
    }
  })();
}

function initField(T: any, canvas: HTMLCanvasElement, stage: HTMLElement | null, fail: () => void): void {
  const BASE_Z = 17;
  const BASE_Y = 4.2;
  const TARGET_Y = 2.2;
  const TARGET_Z = -4;
  const GROUND_Y = -1.7;
  const RING_Y = 3.3;
  const RING_Z = -10.6;
  const FOV = 42;
  const FIXED_TIME = 6.4;

  // ------------------------------------------------------------------ renderer
  let renderer: any;
  try {
    renderer = new T.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
  } catch {
    fail();
    return;
  }
  if (!renderer || !renderer.getContext()) {
    fail();
    return;
  }
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.NoToneMapping;

  const scene = new T.Scene();
  scene.fog = new T.FogExp2(PALETTES.dark.fog, PALETTES.dark.fogDensity);

  const camera = new T.PerspectiveCamera(FOV, 16 / 9, 0.1, 160);
  camera.position.set(0, BASE_Y, BASE_Z);
  const lookTarget = new T.Vector3(0, TARGET_Y, TARGET_Z);
  camera.lookAt(lookTarget);

  const tmpColor = new T.Color();
  const WHITE = new T.Color(0xffffff);

  // --------------------------------------------------------- state (declared early
  // so helpers can be called while the scene is still being assembled)
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');

  let disposed = false;
  let contextLost = false;
  let visible = true;
  let pageHidden = document.hidden;
  let rafId = 0;
  let lastTime = 0;
  let elapsed = FIXED_TIME;
  let viewZ = BASE_Z;
  let scrollPct = 0;
  let scrollRaf = 0;
  let resizeRaf = 0;
  let heroHeight = 1;
  let targetX = 0;
  let targetY = 0;
  let curX = 0;
  let curY = 0;
  let pointerActive = false;
  let currentTheme: ThemeName = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  let additiveState: boolean | null = null;
  let gridHelper: any = null;

  // ------------------------------------------------------------------- candles
  const bodyGeo = new T.BoxGeometry(1, 1, 1);
  const wickGeo = new T.BoxGeometry(1, 1, 1);
  const bodyMat = new T.MeshBasicMaterial({ toneMapped: false });
  const wickMat = new T.MeshBasicMaterial({ toneMapped: false });
  const rows: CandleRow[] = [];
  const dummy = new T.Object3D();

  for (const def of ROW_DEFS) {
    const rng = mulberry32(def.seed);
    const n = def.count;
    const closes: number[] = new Array(n);
    const opens: number[] = new Array(n);
    const highs: number[] = new Array(n);
    const lows: number[] = new Array(n);

    let walk = 0;
    for (let i = 0; i < n; i++) {
      walk += (rng() - 0.47) * def.vol + def.drift;
      closes[i] = walk + def.shape(i / (n - 1));
    }
    opens[0] = closes[0] - (rng() - 0.5) * def.vol * 0.8;
    for (let i = 1; i < n; i++) {
      opens[i] = closes[i - 1] + (rng() - 0.5) * def.vol * 0.18;
    }
    let minLow = Infinity;
    for (let i = 0; i < n; i++) {
      const hi = Math.max(opens[i], closes[i]);
      const lo = Math.min(opens[i], closes[i]);
      highs[i] = hi + (0.12 + rng() * 0.55) * def.wickVol;
      lows[i] = lo - (0.12 + rng() * 0.55) * def.wickVol;
      if (lows[i] < minLow) minLow = lows[i];
    }

    const group = new T.Group();
    const body = new T.InstancedMesh(bodyGeo, bodyMat, n);
    const wick = new T.InstancedMesh(wickGeo, wickMat, n);
    body.frustumCulled = false;
    wick.frustumCulled = false;

    const kinds = new Uint8Array(n);
    const jitters = new Float32Array(n);
    const wickW = Math.max(0.035, def.bodyW * 0.16);

    for (let i = 0; i < n; i++) {
      const x = (i - (n - 1) / 2) * def.spacing + def.xOffset;
      const open = opens[i];
      const close = closes[i];
      const up = close >= open;
      const bodyLow = Math.min(open, close);
      const bodyHigh = Math.max(open, close);
      const bodyH = Math.max(0.05, (bodyHigh - bodyLow) * def.scale);
      const bodyY = def.yBase + ((bodyLow + bodyHigh) / 2 - minLow) * def.scale;

      dummy.position.set(x, bodyY, def.z);
      dummy.scale.set(def.bodyW, bodyH, def.bodyD);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      body.setMatrixAt(i, dummy.matrix);

      const wickH = Math.max(0.05, (highs[i] - lows[i]) * def.scale);
      const wickY = def.yBase + ((highs[i] + lows[i]) / 2 - minLow) * def.scale;
      dummy.position.set(x, wickY, def.z);
      dummy.scale.set(wickW, wickH, wickW);
      dummy.updateMatrix();
      wick.setMatrixAt(i, dummy.matrix);

      if (up) kinds[i] = rng() < 0.24 ? 1 : 0;
      else kinds[i] = rng() < 0.42 ? 3 : 2;
      jitters[i] = 0.86 + rng() * 0.2;
    }
    body.instanceMatrix.needsUpdate = true;
    wick.instanceMatrix.needsUpdate = true;
    group.add(body, wick);
    scene.add(group);
    rows.push({ group, body, wick, kinds, jitters, parallax: def.parallax });
  }

  function applyCandleColors(p: Palette): void {
    const swatches = [p.upGold, p.upGreen, p.downViolet, p.downRose];
    for (const row of rows) {
      const { kinds, jitters, body, wick } = row;
      for (let i = 0; i < kinds.length; i++) {
        tmpColor.setHex(swatches[kinds[i]]).multiplyScalar(jitters[i]);
        body.setColorAt(i, tmpColor);
        wick.setColorAt(i, tmpColor.lerp(WHITE, 0.14));
      }
      if (body.instanceColor) body.instanceColor.needsUpdate = true;
      if (wick.instanceColor) wick.instanceColor.needsUpdate = true;
    }
  }

  // ---------------------------------------------------------------- grid floor
  const gridUniforms = {
    uTime: { value: 0 },
    uOpacity: { value: PALETTES.dark.gridOpacity },
    uPulse: { value: PALETTES.dark.gridPulse },
    uColorA: { value: new T.Color(PALETTES.dark.gridA) },
    uColorB: { value: new T.Color(PALETTES.dark.gridB) },
    uColorC: { value: new T.Color(PALETTES.dark.gridC) },
  };
  const gridMesh = new T.Mesh(
    new T.PlaneGeometry(150, 110, 1, 1),
    new T.ShaderMaterial({
      uniforms: gridUniforms,
      vertexShader: GRID_VERTEX,
      fragmentShader: GRID_FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: T.NormalBlending,
      fog: false,
    }),
  );
  gridMesh.rotation.x = -Math.PI / 2;
  gridMesh.position.set(0, GROUND_Y, -22);
  gridMesh.renderOrder = -5;
  scene.add(gridMesh);

  function activateGridFallback(): void {
    if (gridHelper) return;
    gridMesh.visible = false;
    try {
      const helper = new T.GridHelper(96, 48, 0x7c5cff, 0x4a3d8a);
      helper.position.set(0, GROUND_Y + 0.01, -18);
      helper.renderOrder = -4;
      const helperMaterial = helper.material;
      const list = Array.isArray(helperMaterial) ? helperMaterial : [helperMaterial];
      for (const material of list) {
        material.transparent = true;
        material.opacity = PALETTES[currentTheme].helperOpacity;
        material.depthWrite = false;
        material.needsUpdate = true;
      }
      scene.add(helper);
      gridHelper = helper;
    } catch {
      /* keep the CSS stage background as the only floor */
    }
  }

  // ---------------------------------------------------------------- glow planes
  function makeGlowTexture(): any {
    const textureCanvas = document.createElement('canvas');
    textureCanvas.width = 256;
    textureCanvas.height = 256;
    const ctx = textureCanvas.getContext('2d');
    if (!ctx) return null;
    const gradient = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.28, 'rgba(255,255,255,0.55)');
    gradient.addColorStop(0.6, 'rgba(255,255,255,0.14)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 256, 256);
    const texture = new T.CanvasTexture(textureCanvas);
    texture.colorSpace = T.SRGBColorSpace;
    return texture;
  }

  const glowTex = makeGlowTexture();
  const glowGroup = new T.Group();
  let glowVioletMat: any = null;
  let glowGoldMat: any = null;
  if (glowTex) {
    const glowBase = {
      map: glowTex,
      transparent: true,
      depthWrite: false,
      blending: T.AdditiveBlending,
      toneMapped: false,
      fog: false,
    };
    glowVioletMat = new T.MeshBasicMaterial({ ...glowBase });
    glowGoldMat = new T.MeshBasicMaterial({ ...glowBase });
    const violetGlow = new T.Mesh(new T.PlaneGeometry(30, 16), glowVioletMat);
    violetGlow.position.set(0, 3.4, -13);
    violetGlow.renderOrder = -4;
    const goldGlow = new T.Mesh(new T.PlaneGeometry(26, 10), glowGoldMat);
    goldGlow.position.set(0, 0.4, -11.5);
    goldGlow.renderOrder = -4;
    glowGroup.add(violetGlow, goldGlow);
  }
  scene.add(glowGroup);

  // --------------------------------------------------------------------- rings
  const ringGroup = new T.Group();
  const RING_DEFS: Array<{ radius: number; tube: number; key: RingHandle['key']; ax: number; ay: number; phase: number; speed: number }> = [
    { radius: 5.7, tube: 0.02, key: 'gold', ax: 1.08, ay: 0.32, phase: 0.0, speed: 0.045 },
    { radius: 4.35, tube: 0.024, key: 'violet', ax: 1.24, ay: -0.26, phase: 2.1, speed: -0.06 },
    { radius: 3.05, tube: 0.016, key: 'pale', ax: 0.82, ay: 0.5, phase: 4.2, speed: 0.08 },
  ];
  const rings: RingHandle[] = [];
  for (const def of RING_DEFS) {
    const mat = new T.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      blending: T.AdditiveBlending,
      toneMapped: false,
      fog: false,
    });
    const mesh = new T.Mesh(new T.TorusGeometry(def.radius, def.tube, 6, 160), mat);
    mesh.rotation.set(def.ax, def.ay, def.phase);
    ringGroup.add(mesh);
    rings.push({ mesh, mat, ax: def.ax, ay: def.ay, phase: def.phase, speed: def.speed, key: def.key });
  }
  scene.add(ringGroup);

  // ----------------------------------------------------------------- particles
  const PARTICLE_COUNT = 760;
  const P_Y_MIN = -1.4;
  const P_SPAN = 13.5;
  const pRng = mulberry32(0x5eedc0de);
  const pPos = new Float32Array(PARTICLE_COUNT * 3);
  const pColor = new Float32Array(PARTICLE_COUNT * 3);
  const pSize = new Float32Array(PARTICLE_COUNT);
  const pSeed = new Float32Array(PARTICLE_COUNT);
  const pKind = new Uint8Array(PARTICLE_COUNT);

  for (let i = 0; i < PARTICLE_COUNT; i++) {
    pPos[i * 3] = (pRng() * 2 - 1) * 19;
    pPos[i * 3 + 1] = P_Y_MIN + pRng() * P_SPAN;
    pPos[i * 3 + 2] = -12 + pRng() * 23;
    pSeed[i] = pRng();
    pSize[i] = 1.0 + Math.pow(pRng(), 2.4) * 3.0;
    pKind[i] = pRng() < 0.42 ? 0 : pRng() < 0.72 ? 1 : 2;
  }

  const particleGeo = new T.BufferGeometry();
  particleGeo.setAttribute('position', new T.Float32BufferAttribute(pPos, 3));
  particleGeo.setAttribute('aColor', new T.Float32BufferAttribute(pColor, 3));
  particleGeo.setAttribute('aSize', new T.Float32BufferAttribute(pSize, 1));
  particleGeo.setAttribute('aSeed', new T.Float32BufferAttribute(pSeed, 1));

  const particleUniforms = {
    uTime: { value: 0 },
    uPixelRatio: { value: renderer.getPixelRatio() },
    uYMin: { value: P_Y_MIN },
    uHeight: { value: P_SPAN },
    uOpacity: { value: PALETTES.dark.particleOpacity },
  };
  const particleMat = new T.ShaderMaterial({
    uniforms: particleUniforms,
    vertexShader: PARTICLE_VERTEX,
    fragmentShader: PARTICLE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: T.AdditiveBlending,
    fog: false,
  });
  const particles = new T.Points(particleGeo, particleMat);
  particles.frustumCulled = false;
  particles.renderOrder = 2;
  scene.add(particles);

  function applyParticleColors(p: Palette): void {
    const attribute = particleGeo.getAttribute('aColor');
    if (!attribute) return;
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      tmpColor.setHex(p.particles[pKind[i]]);
      attribute.setXYZ(i, tmpColor.r, tmpColor.g, tmpColor.b);
    }
    attribute.needsUpdate = true;
  }

  // ------------------------------------------------------------------- palette
  function applyTheme(theme: ThemeName, force = false): void {
    const p = PALETTES[theme];
    scene.fog.color.setHex(p.fog);
    scene.fog.density = p.fogDensity;

    applyCandleColors(p);

    gridUniforms.uColorA.value.setHex(p.gridA);
    gridUniforms.uColorB.value.setHex(p.gridB);
    gridUniforms.uColorC.value.setHex(p.gridC);
    gridUniforms.uOpacity.value = p.gridOpacity;
    gridUniforms.uPulse.value = p.gridPulse;

    applyParticleColors(p);
    particleUniforms.uOpacity.value = p.particleOpacity;

    for (const ring of rings) {
      const swatch = ring.key === 'gold' ? p.ringGold : ring.key === 'violet' ? p.ringViolet : p.ringPale;
      ring.mat.color.setHex(swatch);
      ring.mat.opacity = p.ringOpacity;
    }

    if (glowVioletMat) {
      glowVioletMat.color.setHex(p.glowViolet);
      glowVioletMat.opacity = p.glowVioletOpacity;
    }
    if (glowGoldMat) {
      glowGoldMat.color.setHex(p.glowGold);
      glowGoldMat.opacity = p.glowGoldOpacity;
    }

    if (gridHelper) {
      const helperMaterial = gridHelper.material;
      const list = Array.isArray(helperMaterial) ? helperMaterial : [helperMaterial];
      for (const material of list) material.opacity = p.helperOpacity;
    }

    if (force || additiveState !== p.additive) {
      additiveState = p.additive;
      const blending = p.additive ? T.AdditiveBlending : T.NormalBlending;
      for (const ring of rings) {
        ring.mat.blending = blending;
        ring.mat.needsUpdate = true;
      }
      if (glowVioletMat) {
        glowVioletMat.blending = blending;
        glowVioletMat.needsUpdate = true;
      }
      if (glowGoldMat) {
        glowGoldMat.blending = blending;
        glowGoldMat.needsUpdate = true;
      }
      particleMat.blending = blending;
      particleMat.needsUpdate = true;
    }

    renderIfIdle();
  }

  // ------------------------------------------------------------ render pipeline
  function applyScene(): void {
    const s = scrollPct;
    const sx = curX;
    const sy = curY;

    camera.position.set(sx * 1.55, BASE_Y - sy * 0.85 + s * 1.5, viewZ - s * 2.4);
    lookTarget.set(sx * 0.55, TARGET_Y - sy * 0.28 + s * 0.7, TARGET_Z);
    camera.lookAt(lookTarget);

    for (const row of rows) {
      row.group.position.x = sx * row.parallax;
      row.group.position.y = -sy * row.parallax * 0.36 + s * row.parallax * 0.22;
    }
    particles.position.set(sx * 0.7, -sy * 0.24 + s * 0.35, 0);
    glowGroup.position.set(sx * 0.16, -sy * 0.06 + s * 0.12, 0);
    ringGroup.position.set(sx * 0.3, RING_Y - sy * 0.1 + s * 0.22, RING_Z);

    gridUniforms.uTime.value = elapsed;
    particleUniforms.uTime.value = elapsed;

    for (const ring of rings) {
      ring.mesh.rotation.x = ring.ax + Math.sin(elapsed * 0.17 + ring.phase) * 0.14;
      ring.mesh.rotation.y = ring.ay + Math.cos(elapsed * 0.13 + ring.phase) * 0.2;
      ring.mesh.rotation.z = ring.phase + elapsed * ring.speed;
    }
  }

  function draw(): void {
    try {
      renderer.render(scene, camera);
    } catch {
      // A failed shader compile surfaces on first render: swap in the GridHelper.
      if (!gridHelper) {
        activateGridFallback();
        try {
          renderer.render(scene, camera);
          return;
        } catch {
          /* fall through to the CSS-only stage */
        }
      }
      stopLoop();
      fail();
    }
  }

  function renderStatic(): void {
    if (disposed || contextLost) return;
    elapsed = FIXED_TIME;
    curX = 0;
    curY = 0;
    applyScene();
    draw();
  }

  function renderIfIdle(): void {
    if (!rafId && !disposed && !contextLost && visible && !pageHidden) renderStatic();
  }

  function shouldAnimate(): boolean {
    return !disposed && !contextLost && visible && !pageHidden && !reduced.matches;
  }

  function tick(now: number): void {
    rafId = 0;
    if (!shouldAnimate()) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    elapsed += dt;

    // Pointer targets on fine pointers; slow autonomous drift otherwise.
    let tx = Math.sin(elapsed * 0.23) * 0.5 + Math.sin(elapsed * 0.11 + 1.7) * 0.18;
    let ty = Math.cos(elapsed * 0.19) * 0.32;
    if (pointerActive && finePointer.matches) {
      tx = targetX;
      ty = targetY;
    }
    const response = 1 - Math.exp(-dt * 4.2);
    curX += (tx - curX) * response;
    curY += (ty - curY) * response;

    applyScene();
    draw();
    if (shouldAnimate()) rafId = requestAnimationFrame(tick);
  }

  function startLoop(): void {
    if (rafId || !shouldAnimate()) return;
    lastTime = performance.now();
    rafId = requestAnimationFrame(tick);
  }

  function stopLoop(): void {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function sync(): void {
    if (disposed) return;
    if (shouldAnimate()) {
      startLoop();
    } else {
      stopLoop();
      if (!contextLost && visible && !pageHidden) renderStatic();
    }
  }

  // --------------------------------------------------------------------- sizing
  function measure(): void {
    heroHeight = Math.max(1, stage ? stage.clientHeight : window.innerHeight);
  }

  function applySize(): void {
    const host = canvas.parentElement;
    const width = Math.max(1, Math.round(host ? host.clientWidth : window.innerWidth));
    const height = Math.max(1, Math.round(host ? host.clientHeight : window.innerHeight));
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    particleUniforms.uPixelRatio.value = renderer.getPixelRatio();
    viewZ = BASE_Z + Math.max(0, 1 - camera.aspect / 1.5) * 8.5;
  }

  function onResize(): void {
    if (resizeRaf || disposed) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (disposed) return;
      measure();
      applySize();
      refreshScroll();
      renderIfIdle();
    });
  }

  // --------------------------------------------------------------------- scroll
  function refreshScroll(): boolean {
    const next = Math.min(1, Math.max(0, window.scrollY / heroHeight));
    if (next === scrollPct) return false;
    scrollPct = next;
    if (stage) stage.style.setProperty('--home-scroll', next.toFixed(3));
    return true;
  }

  function onScroll(): void {
    if (scrollRaf || disposed) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (disposed) return;
      if (refreshScroll()) renderIfIdle();
    });
  }

  // -------------------------------------------------------------------- pointer
  function onPointerMove(event: PointerEvent): void {
    if (event.pointerType === 'touch') return;
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    targetX = Math.max(-1, Math.min(1, (event.clientX / w) * 2 - 1));
    targetY = Math.max(-1, Math.min(1, (event.clientY / h) * 2 - 1));
    pointerActive = true;
  }

  function onPointerExit(): void {
    pointerActive = false;
  }

  // -------------------------------------------------------- lifecycle + events
  function onVisibility(): void {
    pageHidden = document.hidden;
    sync();
  }

  let io: IntersectionObserver | null = null;
  let ro: ResizeObserver | null = null;

  function onIntersect(entries: IntersectionObserverEntry[]): void {
    const entry = entries[entries.length - 1];
    if (!entry) return;
    visible = entry.isIntersecting;
    sync();
  }

  function onThemeChange(event: Event): void {
    const detail = (event as CustomEvent<{ theme?: string } | undefined>).detail;
    const next: ThemeName = detail && detail.theme
      ? (detail.theme === 'light' ? 'light' : 'dark')
      : (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
    currentTheme = next;
    applyTheme(currentTheme);
  }

  function onReducedChange(): void {
    if (reduced.matches) {
      stopLoop();
      renderIfIdle();
    } else {
      sync();
    }
  }

  function onContextLost(event: Event): void {
    if (disposed) return;
    event.preventDefault();
    contextLost = true;
    stopLoop();
    fail();
  }

  function onContextRestored(): void {
    if (disposed) return;
    contextLost = false;
    stage?.classList.remove('is-fallback');
    applySize();
    applyTheme(currentTheme, true);
    sync();
  }

  function destroy(): void {
    if (disposed) return;
    disposed = true;
    stopLoop();
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    io?.disconnect();
    ro?.disconnect();
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('blur', onPointerExit);
    document.documentElement.removeEventListener('mouseleave', onPointerExit);
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pagehide', destroy);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('vaelor:themechange', onThemeChange as EventListener);
    reduced.removeEventListener?.('change', onReducedChange);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);

    try {
      scene.traverse((object: any) => {
        if (object.geometry && typeof object.geometry.dispose === 'function') object.geometry.dispose();
        const material = object.material;
        if (!material) return;
        const list = Array.isArray(material) ? material : [material];
        for (const entry of list) {
          if (entry.map && typeof entry.map.dispose === 'function') entry.map.dispose();
          if (typeof entry.dispose === 'function') entry.dispose();
        }
      });
      if (glowTex && typeof glowTex.dispose === 'function') glowTex.dispose();
      renderer.dispose();
    } catch {
      /* disposal is best effort */
    }

    delete canvas.dataset.mounted;
  }

  // ------------------------------------------------------------------- wire up
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('blur', onPointerExit);
  document.documentElement.addEventListener('mouseleave', onPointerExit);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('pagehide', destroy);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('vaelor:themechange', onThemeChange as EventListener);
  reduced.addEventListener?.('change', onReducedChange);
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  if ('IntersectionObserver' in window && stage) {
    io = new IntersectionObserver(onIntersect, { threshold: 0 });
    io.observe(stage);
  }
  if ('ResizeObserver' in window) {
    ro = new ResizeObserver(onResize);
    ro.observe(canvas.parentElement ?? canvas);
  }

  measure();
  applySize();
  refreshScroll();
  if (stage) stage.classList.remove('is-fallback');
  applyTheme(currentTheme, true);

  if (shouldAnimate()) startLoop();
  else sync();
}
