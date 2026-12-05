// Breadboard site: a wrapped 3D meadow you fly through on scroll, with the
// app's own UI pieces choreographed in CSS 3D above it.
import * as THREE from "./vendor/three.module.min.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const cl = (x) => Math.min(1, Math.max(0, x));
const seg = (p, a, b) => cl((p - a) / (b - a));
const ease = (t) => t * t * (3 - 2 * t);
const eo = (t) => 1 - Math.pow(1 - t, 3);
const mix = (a, b, t) => a + (b - a) * t;
const bump = (p, a, b, c, d) => Math.min(seg(p, a, b), 1 - seg(p, c, d));
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const root = document.documentElement;
const q = new URLSearchParams(location.search);
// daytime visitors arrive at dusk, night visitors at night
const hour = new Date().getHours();
const tod = q.get("tod") || (hour >= 7 && hour < 19 ? "dusk" : "night");
root.dataset.tod = tod;

/* ------------------------------------------------------------------ */
/* pixel grass, the strip under the app's browser bar                  */
/* ------------------------------------------------------------------ */
function seeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
(function pixelGrass() {
  const r = seeded(7), c = document.createElement("canvas");
  c.width = 420; c.height = 14;
  const g = c.getContext("2d");
  const greens = ["#3f7d4a", "#5fa05a", "#8cc27a", "#2f6b3a", "#a9d49a"];
  const blooms = ["#e58fb8", "#f2d15c", "#9a8cf0", "#ffffff", "#f08a5c"];
  let clump = 0;
  for (let x = 0; x < c.width; x++) {
    if (r() < 0.06) clump = 3 + r() * 8;
    clump *= 0.86;
    const h = Math.round(1 + r() * 2.5 + clump * r());
    g.fillStyle = greens[(r() * greens.length) | 0];
    g.fillRect(x, 14 - h, 1, h);
    if (r() < 0.022) {
      const top = 14 - h - 3 - ((r() * 3) | 0);
      g.fillStyle = "#5fa05a"; g.fillRect(x, top + 2, 1, 14 - top);
      g.fillStyle = blooms[(r() * blooms.length) | 0]; g.fillRect(x - 1, top, 3, 2); g.fillRect(x, top - 1, 1, 4);
      g.fillStyle = "#f2d15c"; g.fillRect(x, top, 1, 1);
    }
  }
  root.style.setProperty("--grass", `url(${c.toDataURL()})`);
})();

/* ------------------------------------------------------------------ */
/* knowledge map data, shared by the 3D map and the mini map           */
/* ------------------------------------------------------------------ */
const CLUSTERS = [
  { name: "Customer research", c: "#1f9461", c2: "#d43a5c", n: 620, r: 3.4, x: -4.6, y: -1.6 },
  { name: "Product", c: "#2f77d0", c2: "#d9702a", n: 700, r: 3.8, x: 4.6, y: -0.4 },
  { name: "Engineering", c: "#7a57c4", c2: "#7a57c4", n: 260, r: 2.0, x: -0.4, y: 3.3 },
  { name: "Marketing", c: "#d9702a", c2: "#d9702a", n: 200, r: 1.5, x: 4.0, y: 4.9 },
  { name: "Finance", c: "#0f8f8f", c2: "#0f8f8f", n: 150, r: 1.2, x: -4.9, y: 3.9 },
  { name: "Hiring", c: "#c23aa0", c2: "#c23aa0", n: 150, r: 1.2, x: 0.5, y: -5.2 },
  { name: "Legal", c: "#b08a12", c2: "#b08a12", n: 140, r: 1.1, x: 5.9, y: -5.3 },
  { name: "Reading list", c: "#d43a5c", c2: "#d43a5c", n: 90, r: 0.8, x: -1.8, y: 5.9 },
];
const NODE_TOTAL = CLUSTERS.reduce((a, c) => a + c.n, 0);
let LINK_TOTAL = 0;

(function miniMap() {
  const cv = $("#minimap"); if (!cv) return;
  const g = cv.getContext("2d"), r = seeded(3);
  for (const c of CLUSTERS) {
    const cx = 220 + c.x * 26, cy = 165 - c.y * 20;
    for (let i = 0; i < c.n / 5; i++) {
      const a = r() * 6.283, d = Math.sqrt(r()) * c.r * 22;
      g.fillStyle = r() < 0.3 ? c.c2 : c.c; g.globalAlpha = 0.85;
      g.beginPath(); g.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d * 0.8, 1.7, 0, 6.3); g.fill();
    }
  }
})();

/* ------------------------------------------------------------------ */
/* 3D field                                                            */
/* ------------------------------------------------------------------ */
const L = 80, BACK = 7, K = (Math.PI * 2) / L;
const pathX = (z) => 3 * Math.sin(z * K);
const hgt = (x, z) => {
  const dx = x - pathX(z);
  return Math.min(0.011 * dx * dx, 5) + 0.35 * Math.sin(x * 0.21 + z * K * 2) * Math.cos(z * K * 3);
};
const GLSL = /* glsl */ `
  #define NIGHTLIGHT ${tod === "dusk" ? "0.86" : "0.62"}
  #define L 80.0
  #define BACK 7.0
  #define K 0.0785398
  uniform float uCamZ, uTime, uDay, uAspect, uScale, uLift;
  uniform vec2 uMouse;
  uniform vec3 uFog;
  float pathX(float z){ return 3.0*sin(z*K); }
  float hgt(vec2 p){ float dx = p.x - pathX(p.y);
    return min(0.011*dx*dx, 5.0) + 0.35*sin(p.x*0.21 + p.y*K*2.0)*cos(p.y*K*3.0); }
  // world z for a point stored at z0: fixed in the world, wrapped ahead of the camera
  float wrapZ(float z0, out float rel){ rel = mod(uCamZ + BACK + z0, L); return uCamZ + BACK - rel; }
  float spot(vec3 mv){ vec2 d = vec2(mv.x - 6.0, mv.z + 19.0); return exp(-dot(d,d)/130.0) * (1.0 - uDay); }
  vec2 repel(vec4 c, float amt){ vec2 d = c.xy/c.w - uMouse; d.x *= uAspect;
    float f = exp(-dot(d,d)*13.0); return normalize(d + 1e-4) * f * amt * c.w * vec2(1.0/uAspect, 1.0); }
`;

const canvas = $("#field");
let renderer = null;
try {
  renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
} catch (e) { console.warn("WebGL unavailable", e); }

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
const U = {
  uCamZ: { value: 0 }, uTime: { value: 0 }, uDay: { value: 0 }, uAspect: { value: 1 }, uScale: { value: 500 },
  uMouse: { value: new THREE.Vector2(9, 9) }, uFog: { value: new THREE.Color("#0a0e0b") }, uMap: { value: 0 }, uLift: { value: 0 },
};
const small = innerWidth < 800;
const graph = new THREE.Group();
const centers = [];

if (renderer) {
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  const rnd = seeded(11);

  // ground
  {
    const geo = new THREE.PlaneGeometry(120, 104, 100, 80); geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      uniforms: U,
      vertexShader: GLSL + `varying float vFog; varying vec3 vMv; varying vec2 vW;
        void main(){ vec4 w = modelMatrix*vec4(position,1.0); w.y = hgt(w.xz); vW = w.xz;
          vec4 mv = viewMatrix*w; vMv = mv.xyz; vFog = smoothstep(9.0, 62.0, -mv.z); gl_Position = projectionMatrix*mv; }`,
      fragmentShader: GLSL + `varying float vFog; varying vec3 vMv; varying vec2 vW;
        void main(){ float n = sin(vW.x*1.7)*sin(vW.y*1.3)*0.5+0.5;
          vec3 night = mix(vec3(0.016,0.035,0.022), vec3(0.03,0.07,0.04), n) + spot(vMv)*vec3(0.10,0.13,0.05);
          vec3 day = mix(vec3(0.22,0.46,0.20), vec3(0.34,0.60,0.26), n);
          gl_FragColor = vec4(mix(mix(night, day, uDay), uFog, vFog), 1.0); }`,
    });
    const ground = new THREE.Mesh(geo, mat); ground.frustumCulled = false;
    ground.onBeforeRender = () => { ground.position.z = U.uCamZ.value - 42; ground.updateMatrixWorld(); };
    scene.add(ground);
  }

  // grass blades: one triangle each
  {
    const N = small ? 60000 : 150000;
    const pos = new Float32Array(N * 9), cor = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      const x = ((rnd() + rnd() + rnd() - 1.5) / 1.5) * 46, z0 = rnd() * L, r = rnd();
      for (let k = 0; k < 3; k++) { pos.set([x, r, z0], i * 9 + k * 3); cor[i * 3 + k] = k; }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("aCorner", new THREE.BufferAttribute(cor, 1));
    const mat = new THREE.ShaderMaterial({
      uniforms: U, side: THREE.DoubleSide,
      vertexShader: GLSL + `attribute float aCorner; varying float vT, vFog, vR, vSpot;
        void main(){ float rel; float wz = wrapZ(position.z, rel); float r = position.y;
          vec3 p = vec3(position.x, 0.0, wz); p.y = hgt(p.xz);
          float grow = 1.0 - smoothstep(L*0.55, L*0.97, rel);
          float h = (0.34 + r*0.8) * grow;
          float tip = step(1.5, aCorner);
          float side = aCorner < 0.5 ? -1.0 : (aCorner < 1.5 ? 1.0 : 0.0);
          p.x += side * (0.028 + 0.03*fract(r*7.3));
          float wind = sin(uTime*1.3 + p.x*0.6 + wz*0.4 + r*6.28)*0.12 + sin(uTime*0.6 + wz*0.15 + p.x*0.1)*0.12;
          p.y += tip*h; p.x += tip*(wind + (fract(r*13.7)-0.5)*0.34); p.z += tip*(fract(r*5.1)-0.5)*0.3;
          vec4 mv = viewMatrix*vec4(p,1.0); vec4 c = projectionMatrix*mv;
          c.xy += tip * repel(c, 0.10);
          gl_Position = c; vT = tip; vR = r; vSpot = spot(mv.xyz); vFog = smoothstep(9.0, 62.0, -mv.z); }`,
      fragmentShader: GLSL + `varying float vT, vFog, vR, vSpot;
        void main(){ float t = vT*vT;
          vec3 night = mix(vec3(0.012,0.03,0.018), vec3(0.07,0.20,0.10) + vR*vec3(0.03,0.07,0.02), t) + vSpot*t*vec3(0.42,0.50,0.20);
          vec3 day = mix(vec3(0.16,0.38,0.15), vec3(0.50,0.76,0.30) + vR*vec3(0.14,0.10,0.02), t);
          gl_FragColor = vec4(mix(mix(night, day, uDay), uFog, vFog), 1.0); }`,
    });
    const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; scene.add(m);
  }

  // flowers: petal-shaped point sprites that bloom as they come close
  {
    const N = small ? 12000 : 30000;
    const pal = ["#a98bf5", "#f07fb0", "#f6d254", "#f4854a", "#f7f3e6", "#7fa8f5", "#e25a7a"].map((c) => new THREE.Color(c));
    const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), seed = new Float32Array(N * 2);
    for (let i = 0; i < N; i++) {
      const x = ((rnd() + rnd() - 1) / 1) * 44, z0 = rnd() * L;
      const patch = Math.sin(x * 0.21 + 1.3) * Math.cos(z0 * K * 2) + Math.sin(x * 0.09 - z0 * K * 3);
      const c = pal[Math.abs(Math.floor((patch + 2) * 1.7 + rnd() * 1.6)) % pal.length];
      pos.set([x, rnd(), z0], i * 3); col.set([c.r, c.g, c.b], i * 3); seed.set([rnd(), rnd()], i * 2);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 2));
    const mat = new THREE.ShaderMaterial({
      uniforms: U, transparent: true, depthWrite: false,
      vertexShader: GLSL + `attribute vec3 color; attribute vec2 aSeed;
        varying vec3 vC; varying float vFog, vBlur, vPh, vN, vA, vSpot;
        void main(){ float rel; float wz = wrapZ(position.z, rel); float r = position.y;
          vec3 p = vec3(position.x, 0.0, wz);
          float grow = 1.0 - smoothstep(L*0.42, L*0.9, rel);
          float lift = step(0.62, aSeed.x) * uLift * uLift;
          p.y = hgt(p.xz) + (0.42 + r*0.72) * grow + lift * (5.0 + aSeed.y*13.0);
          p.x += sin(uTime*1.3 + p.x*0.6 + wz*0.4 + r*6.28)*0.10;
          vec4 mv = viewMatrix*vec4(p,1.0); vec4 c = projectionMatrix*mv;
          c.xy += repel(c, 0.16);
          float near = 1.0 - smoothstep(1.2, 7.5, -mv.z);
          float size = (0.09 + aSeed.x*0.13) * grow * (1.0 + near*1.3);
          gl_PointSize = size * uScale / max(0.4, -mv.z);
          gl_Position = c; vC = color; vBlur = near; vPh = aSeed.y*6.28; vN = aSeed.y < 0.5 ? 5.0 : 6.0;
          vA = grow * (1.0 - smoothstep(-2.6, -0.6, mv.z)) * mix(1.0, 0.7, near) * (1.0 - smoothstep(0.25, 0.9, lift)); vSpot = spot(mv.xyz); vFog = smoothstep(12.0, 60.0, -mv.z); }`,
      fragmentShader: GLSL + `varying vec3 vC; varying float vFog, vBlur, vPh, vN, vA, vSpot;
        void main(){ vec2 q = gl_PointCoord - 0.5; float r = length(q)*2.0; float a = atan(q.y, q.x);
          float pet = mix(0.58 + 0.36*cos(a*vN + vPh), 0.8, vBlur);
          float edge = mix(0.10, 0.75, vBlur);
          float shape = 1.0 - smoothstep(pet - edge, pet, r);
          vec3 col = vC * (0.74 + 0.34*(1.0 - r));
          col = mix(col, vec3(1.0,0.86,0.32), smoothstep(0.24, 0.10, r) * (1.0 - vBlur));
          col *= mix(NIGHTLIGHT + vSpot*1.5, 1.0, uDay);
          float halo = exp(-r*r*3.2) * 0.22 * (1.0 - uDay);
          float alpha = max(shape * mix(1.0, 0.6, vBlur), halo) * vA;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(mix(col, uFog, vFog*0.9), alpha); }`,
    });
    const m = new THREE.Points(geo, mat); m.frustumCulled = false; m.renderOrder = 2; scene.add(m);
  }

  // fireflies and drifting dust
  {
    const N = 420, pos = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) pos.set([(rnd() - 0.5) * 50, rnd(), rnd() * L], i * 3);
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.ShaderMaterial({
      uniforms: U, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: GLSL + `varying float vA;
        void main(){ float rel; float wz = wrapZ(position.z, rel); float r = position.y;
          vec3 p = vec3(position.x + sin(uTime*0.3 + r*40.0)*1.2, 0.0, wz);
          p.y = hgt(p.xz) + 0.5 + r*4.5 + sin(uTime*0.5 + r*90.0)*0.4;
          vec4 mv = viewMatrix*vec4(p,1.0); gl_Position = projectionMatrix*mv;
          gl_PointSize = (0.05 + fract(r*17.0)*0.07) * uScale / max(0.5, -mv.z);
          vA = (0.35 + 0.65*sin(uTime*(1.0 + r*2.0) + r*50.0)) * (1.0 - smoothstep(L*0.5, L*0.9, rel)) * (1.0 - uDay*0.85); }`,
      fragmentShader: `varying float vA; void main(){ float r = length(gl_PointCoord - 0.5)*2.0;
        float i = exp(-r*r*4.0) * max(vA, 0.0); if (i < 0.012) discard; gl_FragColor = vec4(vec3(1.0,0.93,0.62), i); }`,
    });
    const m = new THREE.Points(geo, mat); m.frustumCulled = false; m.renderOrder = 3; scene.add(m);
  }

  // knowledge map: nodes rise out of the meadow and settle into constellations
  {
    const r = seeded(5), pos = [], col = [], extra = [], lines = [];
    const gauss = () => (r() + r() + r() + r() - 2) / 2;
    for (const c of CLUSTERS) {
      const c1 = new THREE.Color(c.c), c2 = new THREE.Color(c.c2), start = pos.length / 3;
      centers.push(new THREE.Vector3(c.x, c.y, 0));
      for (let i = 0; i < c.n; i++) {
        pos.push(c.x + gauss() * c.r * 1.25, c.y + gauss() * c.r * 1.05, gauss() * c.r * 0.7);
        const k = r() < 0.3 ? c2 : c1; col.push(k.r, k.g, k.b);
        extra.push(r(), 0.12 + Math.pow(r(), 3) * 0.26);
      }
      for (let i = 0; i < c.n * 2; i++) {
        const a = start + ((r() * c.n) | 0), b = start + ((r() * c.n) | 0);
        lines.push(pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2], pos[b * 3], pos[b * 3 + 1], pos[b * 3 + 2]);
      }
    }
    const total = pos.length / 3;
    for (let i = 0; i < 160; i++) {
      const a = (r() * total) | 0, b = (r() * total) | 0;
      lines.push(pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2], pos[b * 3], pos[b * 3 + 1], pos[b * 3 + 2]);
    }
    LINK_TOTAL = lines.length / 6;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute("aExtra", new THREE.Float32BufferAttribute(extra, 2));
    const nodes = new THREE.Points(geo, new THREE.ShaderMaterial({
      uniforms: U, transparent: true, depthWrite: false,
      vertexShader: `uniform float uMap, uScale; attribute vec3 color; attribute vec2 aExtra; varying vec3 vC; varying float vA;
        void main(){ float b = smoothstep(aExtra.x*0.6, aExtra.x*0.6 + 0.4, uMap); float e = 1.0 - (1.0-b)*(1.0-b);
          vec3 p = position; p.y -= (1.0 - e) * (9.0 + aExtra.x*7.0); p.xz *= mix(1.7, 1.0, e);
          vec4 mv = modelViewMatrix*vec4(p,1.0); gl_Position = projectionMatrix*mv;
          gl_PointSize = aExtra.y * b * uScale / -mv.z; vC = color; vA = b; }`,
      fragmentShader: `varying vec3 vC; varying float vA; void main(){ float r = length(gl_PointCoord - 0.5)*2.0;
        float a = (1.0 - smoothstep(0.72, 1.0, r)) * vA; if (a < 0.01) discard;
        gl_FragColor = vec4(vC * (0.86 + 0.24*(1.0 - r)), a); }`,
    }));
    const lg = new THREE.BufferGeometry(); lg.setAttribute("position", new THREE.Float32BufferAttribute(lines, 3));
    const links = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x5f7268, transparent: true, opacity: 0, depthWrite: false }));
    nodes.frustumCulled = links.frustumCulled = false; nodes.renderOrder = 6; links.renderOrder = 5;
    graph.add(links, nodes); graph.userData = { links }; graph.visible = false; scene.add(graph);
  }
}

/* ------------------------------------------------------------------ */
/* DOM choreography                                                    */
/* ------------------------------------------------------------------ */
const chapters = Object.fromEntries($$("[data-ch]").map((el) => [el.dataset.ch, { el, top: 0, h: 1, p: 0 }]));
const win = $("#win"), layers = $$(".wl", win), legend = $(".legend"), legendItems = $$(".legend li");
const caps = Object.fromEntries($$(".capx").map((e) => [e.dataset.cap, e]));
const askScene = $("#askScene"), acards = $$(".acard"), hls = [$("#hl0"), $("#hl1"), $("#hl2")];
const ring = $("#ring"), runs = $$(".run"), menu = $("#menu"), menuItems = $$("#menu li");
const typed = $("#typed"), effort = $("#effort"), filters = $(".filters");
const skyDay = $(".sky-day"), shaft = $(".shaft"), inst = $("#inst"), instPill = $("#instPill");
const navLinks = $$(".links a");
const drops = $$(".drop"), demoSteps = $$(".ds"), winAsk = $("#winAsk");
const board = $("#board"), chips = $$(".chip"), wire = $("#wire"), detail = $("#detail");
let chipOn = -2;
const ustack = $("#ustack"), ucards = $$(".ucard"), ulist = $$(".ulist li");
let useOn = -1;
const prisms = $$(".ch-prism").map((sec) => {
  const wrap = sec.querySelector(".prism-wrap"), prism = sec.querySelector(".prism"), faces = [...sec.querySelectorAll(".face")];
  wrap.insertAdjacentHTML("beforeend", '<i class="prism-shadow"></i>');
  return { sec, key: sec.dataset.ch, wrap, prism, faces, copy: sec.querySelector(".copy"), list: [...sec.querySelectorAll(".plist li")], on: -1 };
});
function sizePrisms() {
  for (const p of prisms) {
    const wide = W > 980, isLocal = p.key === "local";
    const pw = wide ? Math.min(460, W * 0.36) : Math.min(380, W - 60);
    const ph = wide ? Math.min(isLocal ? 330 : 410, H - 260) : Math.min(isLocal ? 300 : 380, H * 0.48);
    p.wrap.style.setProperty("--pw", pw + "px"); p.wrap.style.setProperty("--ph", ph + "px");
    const ap = pw / (2 * Math.sqrt(3));
    p.wrap.style.setProperty("--ap", ap + "px"); p.ap = ap;
    p.faces.forEach((f, i) => { f.style.transform = `rotateY(${i * 120}deg) translateZ(${ap.toFixed(1)}px)`; });
  }
}
const ASK = "What slowed onboarding down?";
const PROMPT = "Find out what competitors charge and write me a report";
const EFFORTS = ["Light", "Medium", "High", "Extra high", "Ultra"];
runs.forEach((r) => r.style.setProperty("--c", r.dataset.c));

const labels = CLUSTERS.map((c) => {
  const s = document.createElement("span"); s.textContent = c.name; s.style.setProperty("--c", c.c);
  $("#mapLabels").appendChild(s); return s;
});

let W = 1, H = 1, docH = 1, winScale = 1, winY = 0;
function measure() {
  W = innerWidth; H = innerHeight;
  for (const c of Object.values(chapters)) {
    const r = c.el.getBoundingClientRect(); c.top = r.top + scrollY; c.h = r.height;
  }
  docH = Math.max(1, document.documentElement.scrollHeight - H);
  sizePrisms();
  winScale = Math.min(1, (W - 40) / 1120, (H - 300) / 690);
  winY = Math.min(H / 2 - 24 - 345 * winScale, H * 0.14);
  if (renderer) {
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.75));
    renderer.setSize(W, H, false);
    camera.aspect = W / H; camera.fov = W < H ? 62 : 50; camera.updateProjectionMatrix();
    U.uAspect.value = W / H;
    U.uScale.value = H * renderer.getPixelRatio() * 0.5 * camera.projectionMatrix.elements[5];
  }
}

// installer: open in the hero on wide screens, a pill everywhere else
let instUser = null, instHover = false;
instPill.addEventListener("click", () => { instUser = inst.dataset.open !== "true"; syncInst(); });
inst.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") { instHover = true; syncInst(); } });
inst.addEventListener("pointerleave", () => { instHover = false; syncInst(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { instUser = false; syncInst(); } });
let instAuto = false;
function syncInst() {
  const open = instUser ?? (instAuto || instHover);
  inst.dataset.open = String(open); instPill.setAttribute("aria-expanded", String(open));
}

const mouse = { x: 0, y: 0, tx: 0, ty: 0, on: false };
addEventListener("pointermove", (e) => {
  if (e.pointerType !== "mouse") return;
  mouse.tx = (e.clientX / W) * 2 - 1; mouse.ty = -((e.clientY / H) * 2 - 1); mouse.on = true;
});
document.addEventListener("pointerleave", () => { mouse.on = false; });

const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting && !e.target.classList.contains("in")) { e.target.classList.add("in"); setTimeout(() => e.target.classList.add("settled"), 1500); } }), { threshold: 0.2 });
$$(".rv").forEach((e) => io.observe(e));

let sy = scrollY, first = true, drift = 0, last = performance.now(), lastAuto = null;
let lastTarget = scrollY, speed = 0;
const tmpV = new THREE.Vector3(), look = new THREE.Vector3(), gpos = new THREE.Vector3();
const NIGHT = new THREE.Color(tod === "dusk" ? "#5a3b36" : "#0a0e0b"), DAY = new THREE.Color("#dfeee1");

function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const target = scrollY;
  sy = first || reduced ? target : sy + (target - sy) * (1 - Math.pow(0.0018, dt));
  if (Math.abs(target - sy) < 0.05) sy = target;
  mouse.x += (mouse.tx - mouse.x) * 0.07; mouse.y += (mouse.ty - mouse.y) * 0.07;
  if (!reduced) drift += dt * 0.55;

  for (const c of Object.values(chapters)) c.p = cl((sy - c.top) / Math.max(1, c.h - H));
  const P = chapters, wp = P.win.p, ap = P.ask.p, mp = P.map.p, gp = P.agents.p;
  const dusk = ease(seg((sy + H - P.end.top) / H, 0.05, 0.9));
  const day = ease(seg(wp, 0.22, 0.4)) * (1 - dusk);

  // theme + sky
  const theme = day > 0.5 ? "light" : "dark";
  if (root.dataset.theme !== theme) root.dataset.theme = theme;
  skyDay.style.opacity = day.toFixed(3);
  shaft.style.opacity = ((1 - day) * (0.75 + 0.1 * Math.sin(now / 1700))).toFixed(3);

  // installer + nav state
  const mid = sy + H * 0.5;
  navLinks.forEach((a) => {
    const t = document.querySelector(a.getAttribute("href")); if (!t) return;
    const top = t.offsetTop; a.classList.toggle("on", mid >= top && mid < top + t.offsetHeight);
  });

  // hero drifts up and softens as you leave
  const hp = cl(sy / (H * 0.9));
  const heroIn = $(".hero-in");
  heroIn.style.transform = `translate3d(0,${(-hp * 90).toFixed(1)}px,0) scale(${(1 - hp * 0.06).toFixed(4)})`;
  heroIn.style.opacity = (1 - seg(hp, 0.25, 0.95)).toFixed(3);
  heroIn.style.filter = hp > 0.02 ? `blur(${(hp * 10).toFixed(1)}px)` : "none";

  // 1 · window rises out of the field, then comes apart into layers
  {
    const rise = eo(seg(wp, 0.15, 0.4)), ex = ease(seg(wp, 0.68, 0.84)), out = seg(wp, 0.96, 1);
    const wide = W > 980;
    const rx = mix(76, 0, rise) + ex * 50 - mouse.y * 2 * rise, rz = -ex * 24, ry = mouse.x * 2.5 * rise * (1 - ex);
    const y = winY * (1 - ex * 0.6) + mix(H * 0.6, 0, rise) - ex * H * 0.02, x = ex * (wide ? W * 0.17 : 0);
    const s = winScale * mix(0.5, 1, rise) * mix(1, wide ? 0.7 : 0.7, ex);
    win.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) scale(${s.toFixed(4)}) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) rotateZ(${rz.toFixed(2)}deg)`;
    win.style.opacity = (seg(wp, 0.15, 0.22) * (1 - out)).toFixed(3);
    const active = ex > 0.5 ? 1 + Math.min(4, Math.floor(seg(wp, 0.74, 0.95) * 5)) : 0;
    layers.forEach((l) => {
      const z = +l.dataset.z;
      l.style.transform = `translateZ(${(z * 50 * ex).toFixed(1)}px)`;
      l.classList.toggle("lit", z === active && z > 0);
    });
    legendItems.forEach((li) => li.classList.toggle("on", +li.dataset.l === active));
    caps.a.style.opacity = bump(wp, 0.0, 0.05, 0.26, 0.33).toFixed(3);
    caps.b.style.opacity = bump(wp, 0.36, 0.42, 0.62, 0.67).toFixed(3);
    caps.a.style.transform = `translate3d(0,${(-seg(wp, 0.2, 0.33) * 30).toFixed(1)}px,0)`;
    caps.b.style.transform = `translate3d(0,${((1 - seg(wp, 0.36, 0.42)) * 30).toFixed(1)}px,0)`;
    // the pile of files falls into the field
    drops.forEach((d, i) => {
      const t = seg(wp, 0.015 + i * 0.022, 0.2 + i * 0.022), e = t * t;
      const side = (i % 2 ? 1 : -1) * (0.12 + (i * 0.37 % 1) * 0.3);
      const x = W * (0.5 + side * (1 - e * 0.75)) - 80, yy = mix(-60, H * 0.8, e);
      d.style.opacity = bump(t, 0, 0.12, 0.82, 1).toFixed(3);
      d.style.transform = `translate3d(${x.toFixed(1)}px,${yy.toFixed(1)}px,0) rotate(${((i % 2 ? 1 : -1) * (8 + i * 3) * (1 - e) + side * 40 * e).toFixed(1)}deg) scale(${mix(1, 0.55, e).toFixed(3)})`;
    });
    // the Garden writes itself: sources, pages, map, then a question
    demoSteps.forEach((el) => {
      const s = +el.dataset.s, o = seg(wp, 0.38 + s * 0.026, 0.41 + s * 0.026);
      el.style.opacity = o.toFixed(3);
    });
    const an = Math.round(seg(wp, 0.585, 0.65) * ASK.length);
    if (winAsk.dataset.n !== String(an)) { winAsk.dataset.n = an; winAsk.textContent = an ? ASK.slice(0, an) : winAsk.dataset.empty; winAsk.style.color = an ? "var(--ink-h)" : ""; }
    const lo = seg(wp, 0.7, 0.78) * (1 - out);
    legend.style.opacity = lo.toFixed(3);
    legend.style.transform = `translate3d(${((1 - eo(seg(wp, 0.7, 0.82))) * -40).toFixed(1)}px,0,0)`;
  }

  // 2 · ask here
  {
    const vis = bump(ap, -0.2, 0.0, 0.96, 1.0);
    const inn = eo(seg((sy + H - P.ask.top) / H, 0.3, 1));
    const narrow = W <= 980, s = narrow ? Math.min(1, (W - 16) / 600, (H - 270) / 700) : Math.min(1, H / 820);
    askScene.style.transform = `translate3d(0,${((1 - inn) * 120).toFixed(1)}px,0) scale(${s.toFixed(3)}) rotateY(${(mix(-20, 7, ease(ap)) + mouse.x * 3).toFixed(2)}deg) rotateX(${(mix(9, 2, ap) - mouse.y * 3).toFixed(2)}deg)`;
    askScene.style.opacity = (inn * (1 - seg(ap, 0.95, 1))).toFixed(3);
    $(".ch-ask .copy").style.opacity = (seg((sy + H - P.ask.top) / H, 0.6, 1) * (1 - seg(ap, 0.93, 1))).toFixed(3);
    hls[0].style.setProperty("--hl", ease(seg(ap, 0.05, 0.24)).toFixed(3));
    acards.forEach((c, i) => {
      const t = eo(seg(ap, 0.26 + i * 0.2, 0.42 + i * 0.2));
      c.style.opacity = Math.min(1, t * 1.6).toFixed(3);
      c.style.transform = `translate3d(0,${((1 - t) * 70).toFixed(1)}px,${(mix(-260, 40 + i * 55, t)).toFixed(1)}px) rotateX(${((1 - t) * -34).toFixed(2)}deg)`;
      if (hls[i + 1]) hls[i + 1].style.setProperty("--hl", ease(seg(ap, 0.4 + i * 0.2, 0.5 + i * 0.2)).toFixed(3));
    });
    void vis;
  }

  // 3 · knowledge map
  const mapIn = ease(seg(mp, 0.04, 0.4)), mapOut = ease(seg(mp, 0.86, 1));
  const uMap = P.map.p > 0 || sy + H > P.map.top ? seg((sy - P.map.top + H * 0.35) / (P.map.h - H), 0.02, 0.66) * (1 - mapOut) : 0;
  {
    const o = seg((sy + H - P.map.top) / H, 0.7, 1.1) * (1 - seg(mp, 0.9, 1));
    $(".ch-map .copy").style.opacity = o.toFixed(3);
    filters.style.opacity = (uMap * o).toFixed(3);
    const k = eo(seg(uMap, 0.1, 1));
    $("#mG").textContent = Math.round(CLUSTERS.length * k);
    $("#mN").textContent = Math.round(NODE_TOTAL * k).toLocaleString("en-US");
    $("#mC").textContent = Math.round(LINK_TOTAL * k).toLocaleString("en-US");
  }

  // 4 · agents
  {
    const enter = seg((sy + H - P.agents.top) / H, 0.5, 1.1), leave = seg(gp, 0.94, 1);
    const o = enter * (1 - leave);
    $(".ch-agents .copy").style.opacity = o.toFixed(3);
    // an arc of run cards: the one in front faces you, its neighbours curve away
    const R = W < 700 ? 420 : 760, step = W < 700 ? 44 : 31;
    const pos = mix(-0.9, 4, ease(seg(gp, 0, 0.9)));
    ring.style.transform = `translateZ(${-R}px) rotateX(${(-4 - mouse.y * 3).toFixed(2)}deg) rotateY(${(mouse.x * 4).toFixed(2)}deg) scale(${Math.min(1, H / 800).toFixed(3)})`;
    ring.style.opacity = o.toFixed(3);
    runs.forEach((c, i) => {
      const d = i - pos, a = d * step;
      c.style.transform = `rotateY(${a.toFixed(2)}deg) translateZ(${R}px)`;
      c.style.opacity = cl(1.25 - Math.abs(d) * 0.42).toFixed(3);
      c.style.zIndex = String(10 - Math.round(Math.abs(d) * 2));
    });
    const dock = $(".dock");
    dock.style.opacity = (seg(gp, 0.0, 0.08) * (1 - leave)).toFixed(3);
    dock.style.transform = `translateX(-50%) translateY(${((1 - eo(seg(gp, 0.0, 0.1))) * 60).toFixed(1)}px)`;
    const n = Math.round(seg(gp, 0.06, 0.42) * PROMPT.length);
    if (typed.dataset.n !== String(n)) { typed.dataset.n = n; typed.textContent = PROMPT.slice(0, n); }
    const open = gp > 0.5 && gp < 0.93;
    menu.classList.toggle("open", open);
    const idx = open ? Math.min(4, 1 + Math.floor(seg(gp, 0.56, 0.9) * 4)) : 1;
    menuItems.forEach((li, i) => li.classList.toggle("on", i === idx));
    if (effort.textContent !== EFFORTS[idx]) effort.textContent = EFFORTS[idx];
  }

  // 5 · everything inside: parts drop onto the board, then light up one by one
  {
    const xp = P.all.p, wide = W > 980;
    const enter = seg((sy + H - P.all.top) / H, 0.5, 1.05), leave = seg(xp, 0.95, 1), o = enter * (1 - leave);
    $(".ch-all .copy").style.opacity = o.toFixed(3);
    const s = wide ? Math.min(1.05, (W * 0.6) / 860, H / 760) : Math.min(1, (W - 8) / 700, (H - 330) / 420);
    const bx = wide ? W * 0.2 : 0, by = wide ? H * 0.03 : H * 0.2;
    board.style.transform = `translate3d(${bx.toFixed(1)}px,${(by + (1 - eo(enter)) * 140).toFixed(1)}px,0) scale(${s.toFixed(3)}) rotateX(${(54 - mouse.y * 4).toFixed(2)}deg) rotateZ(${(mix(-34, -14, xp) + mouse.x * 5).toFixed(2)}deg)`;
    board.style.opacity = o.toFixed(3);
    const idx = xp < 0.3 ? -1 : Math.min(9, Math.floor(seg(xp, 0.3, 0.93) * 10));
    chips.forEach((c, i) => {
      const t = eo(seg(xp, 0.03 + i * 0.024, 0.14 + i * 0.024)), on = idx >= 0 && [0, 1, 2, 3, 4, 9, 8, 7, 6, 5][idx] === i;
      const bounce = t < 1 ? 0 : 0;
      c.style.opacity = Math.min(1, t * 2).toFixed(3);
      c.style.transform = `translateZ(${((1 - t) * 620 + (on ? 74 : 10) + bounce).toFixed(1)}px) rotateZ(${((1 - t) * (i % 2 ? 50 : -50)).toFixed(1)}deg) scale(${on ? 1.1 : 1})`;
    });
    wire.style.strokeDashoffset = (1 - (idx < 0 ? 0 : Math.min(1, (seg(xp, 0.3, 0.93) * 10) / 9.4))).toFixed(4);
    if (idx !== chipOn) {
      chipOn = idx;
      const order = [0, 1, 2, 3, 4, 9, 8, 7, 6, 5], cur = idx < 0 ? null : chips[order[idx]];
      chips.forEach((c) => { const n = order.indexOf(+c.dataset.i); c.classList.toggle("on", c === cur); c.classList.toggle("done", idx >= 0 && n < idx); });
      if (cur) {
        const g = cur.style.getPropertyValue("--g");
        detail.style.setProperty("--g", g); wire.style.setProperty("--g", g);
        $("#dName").textContent = cur.querySelector("b").textContent; $("#dDesc").textContent = cur.dataset.desc;
        detail.classList.remove("swap"); void detail.offsetWidth; detail.classList.add("swap");
        if (audio && audio.on) audio.note(audio.scale()[idx], 0.08, 2.2, 0.3);
      }
    }
    detail.style.opacity = idx < 0 ? "0" : "1";
    $(".all-more").style.opacity = (seg(xp, 0.86, 0.93) * (1 - leave)).toFixed(3);
  }

  // 6 · uses: a deck of cards, one comes forward at a time
  {
    const up = P.uses.p, wide = W > 980;
    const enter = seg((sy + H - P.uses.top) / H, 0.5, 1.05), leave = seg(up, 0.95, 1), o = enter * (1 - leave);
    $(".ch-uses .copy").style.opacity = o.toFixed(3);
    const raw = seg(up, 0.06, 0.9) * 3, base = Math.min(2, Math.floor(raw));
    const pos = raw >= 3 ? 3 : base + ease(seg(raw - base, 0.3, 0.8));
    const active = Math.round(pos);
    const s = wide ? Math.min(1.08, (W * 0.46) / 520, (H - 150) / 470) : Math.min(1, (W - 28) / 520, (H - 250) / 450);
    ustack.style.transform = `translate3d(0,${((1 - eo(enter)) * 160).toFixed(1)}px,0) scale(${s.toFixed(3)})`;
    ustack.style.opacity = o.toFixed(3);
    ucards.forEach((c, i) => {
      const d = i - pos; let tf, op;
      if (d >= 0) { tf = `translate3d(${(d * 44).toFixed(1)}px,${(-d * 30).toFixed(1)}px,${(-d * 120).toFixed(1)}px) rotateZ(${(d * 3.2).toFixed(2)}deg) rotateY(${(mouse.x * 4 * (d < 0.5 ? 1 : 0)).toFixed(2)}deg) rotateX(${(-mouse.y * 4 * (d < 0.5 ? 1 : 0)).toFixed(2)}deg)`; op = d < 1 ? 1 : 1 - (d - 1) * 0.3; }
      else { const t = -d; tf = `translate3d(${(-t * 90).toFixed(1)}px,${(-t * 300).toFixed(1)}px,${(t * 220).toFixed(1)}px) rotateX(${(t * 28).toFixed(2)}deg) rotateZ(${(-t * 6).toFixed(2)}deg)`; op = 1 - t * 2.2; }
      c.style.transform = tf; c.style.opacity = cl(op).toFixed(3); c.style.zIndex = String(10 - i);
      c.classList.toggle("on", i === active && o > 0.05);
    });
    ulist.forEach((li, i) => li.classList.toggle("on", i === active));
    if (active !== useOn) { if (useOn >= 0 && audio && audio.on && o > 0.05) audio.note(audio.scale()[2 + active * 2], 0.08, 2.4, 0.4); useOn = active; }
  }

  // Teams and Yours: a three-sided prism turns one face at a time
  for (const pr of prisms) {
    const c = P[pr.key], pp = c.p;
    const enter = seg((sy + H - c.top) / H, 0.4, 1.05), leave = seg(pp, 0.94, 1), o = enter * (1 - leave);
    if (o <= 0 && !first) { pr.wrap.style.visibility = "hidden"; continue; }
    pr.wrap.style.visibility = "";
    pr.copy.style.opacity = o.toFixed(3);
    const raw = seg(pp, 0.08, 0.88) * 2, base = Math.min(1, Math.floor(raw));
    const pos = raw >= 2 ? 2 : base + ease(seg(raw - base, 0.25, 0.85));
    const active = Math.round(pos), e = eo(enter);
    const ry = -pos * 120 - (1 - e) * 70 + mouse.x * 7, rx = -9 + (1 - e) * -25 - mouse.y * 4;
    pr.prism.style.transform = `translate3d(0,${((1 - e) * 180 + leave * -120).toFixed(1)}px,${(-pr.ap).toFixed(1)}px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
    pr.wrap.style.opacity = o.toFixed(3);
    pr.faces.forEach((f, i) => {
      let a = ((i * 120 + ry) % 360 + 540) % 360 - 180; // angle of the face from the viewer
      f.style.setProperty("--shade", (Math.min(1, Math.abs(a) / 120) * 0.34).toFixed(3));
    });
    pr.list.forEach((li, i) => li.classList.toggle("on", i === active));
    if (active !== pr.on) { if (pr.on >= 0 && audio && audio.on && o > 0.05) audio.note(audio.scale()[3 + active * 2], 0.08, 2.4, 0.4); pr.on = active; }
  }

  // 3D camera
  if (renderer) {
    const gprog = cl(sy / docH);
    const camZ = 4 - gprog * 150 - drift;
    const cx = pathX(camZ), cy = hgt(cx, camZ) + 1.5 + mapIn * (1 - mapOut) * 0.6;
    camera.position.set(cx + mouse.x * 0.25, cy, camZ);
    const lift = 0.6 + day * 2.1 + dusk * 0.9;
    look.set(pathX(camZ - 10) + mouse.x * 0.9, cy - 0.85 + lift + mouse.y * 0.45, camZ - 10);
    const wideMap = W > 980;
    gpos.set(cx + (wideMap ? 5.2 : 0), cy + 9.5, camZ - (wideMap ? 24 : 32));
    const w = mapIn * (1 - mapOut);
    tmpV.copy(gpos); if (wideMap) tmpV.x -= 4.4;
    look.lerp(tmpV, w);
    camera.lookAt(look);
    camera.rotateZ(-mouse.x * 0.012);

    U.uCamZ.value = camZ; U.uTime.value = now / 1000; U.uDay.value = day; U.uMap.value = uMap; U.uLift.value = ease(seg(uMap, 0.0, 0.7));
    U.uFog.value.copy(NIGHT).lerp(DAY, day);
    if (mouse.on && !reduced) U.uMouse.value.set(mouse.x, mouse.y); else U.uMouse.value.set(9, 9);

    graph.visible = uMap > 0.001;
    if (graph.visible) {
      graph.position.copy(gpos);
      graph.rotation.set(0.38 - mouse.y * 0.06, mix(-0.55, 0.45, mp) + mouse.x * 0.12, 0);
      graph.userData.links.material.opacity = 0.17 * seg(uMap, 0.45, 1);
      graph.updateMatrixWorld();
      labels.forEach((el, i) => {
        tmpV.copy(centers[i]).applyMatrix4(graph.matrixWorld).project(camera);
        const lo = seg(uMap, 0.55 + i * 0.03, 0.8 + i * 0.03) * (1 - seg(mp, 0.84, 0.92));
        el.style.opacity = lo.toFixed(3);
        el.style.transform = `translate3d(${((tmpV.x * 0.5 + 0.5) * W).toFixed(1)}px,${((-tmpV.y * 0.5 + 0.5) * H).toFixed(1)}px,0) translate(-50%,-50%)`;
      });
    }
    renderer.render(scene, camera);
  }

  // feed the sound engine
  const sp = Math.abs(target - lastTarget) / Math.max(dt, 0.001) / 2600; lastTarget = target;
  speed += (Math.min(1.5, sp) - speed) * 0.08;
  if (audio && audio.on) {
    const order = ["win", "ask", "map", "agents"]; let chapter = 0;
    order.forEach((k, n) => { if (sy + H * 0.5 >= P[k].top) chapter = n + 1; });
    if (sy + H * 0.5 >= P.agents.top + P.agents.h) chapter = 5;
    if (dusk > 0.5) chapter = 6;
    audio.update({ day, speed, map: uMap, chapter, typed: (+typed.dataset.n || 0) + (+winAsk.dataset.n || 0), menu: EFFORTS.indexOf(effort.textContent) });
  }

  first = false;
  requestAnimationFrame(frame);
}

// squircle cards: a superellipse outline drawn to each card's exact size
function squirclePath(w, h, r) {
  const p = Math.min(r * 1.7, w / 2, h / 2), c = p * 0.16, i = 0.5, W2 = w - i, H2 = h - i;
  return `M${i + p},${i} L${W2 - p},${i} C${W2 - c},${i} ${W2},${i + c} ${W2},${i + p} L${W2},${H2 - p} C${W2},${H2 - c} ${W2 - c},${H2} ${W2 - p},${H2} L${i + p},${H2} C${i + c},${H2} ${i},${H2 - c} ${i},${H2 - p} L${i},${i + p} C${i},${i + c} ${i + c},${i} ${i + p},${i}Z`;
}
const sqObserver = new ResizeObserver((entries) => entries.forEach(({ target: el }) => {
  const w = el.offsetWidth, h = el.offsetHeight; if (!w || !h) return;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><path d="${squirclePath(w, h, 30)}" fill="#faf7ef" stroke="#bccfc2"/></svg>`;
  el.style.setProperty("--sq", `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
  el.classList.add("sq");
}));

// Sound, made in the browser. It follows the scroll (night crickets, daytime birds,
// a chord that changes per chapter, wind that rises with scroll speed) and answers
// the pointer (moving across the field plucks notes, clicks ring, cards tick).
const soundBtn = $("#sound");
let audio = null;
const SCALE_NIGHT = [220, 261.63, 293.66, 329.63, 392, 440, 523.25, 587.33, 659.25, 783.99];
const SCALE_DAY = [261.63, 293.66, 329.63, 392, 440, 523.25, 587.33, 659.25, 783.99, 880];
const ROOTS = [110, 130.81, 146.83, 164.81, 98, 123.47, 110]; // hero, garden, ask, map, agents, bands, end
function startAudio() {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const master = ctx.createGain(); master.gain.value = 0;
  const comp = ctx.createDynamicsCompressor(); master.connect(comp); comp.connect(ctx.destination);
  // a little space: two feedback delays
  const wet = ctx.createGain(); wet.gain.value = 0.32; wet.connect(master);
  [0.31, 0.47].forEach((t) => { const d = ctx.createDelay(1); d.delayTime.value = t; const f = ctx.createGain(); f.gain.value = 0.36; d.connect(f); f.connect(d); d.connect(wet); wet.in = wet.in || ctx.createGain(); wet.in.connect(d); });
  const bus = ctx.createGain(); bus.connect(master); bus.connect(wet.in);

  // wind
  const len = ctx.sampleRate * 4, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
  let b = 0; for (let n = 0; n < len; n++) { b = b * 0.985 + (Math.random() * 2 - 1) * 0.12; d[n] = b; }
  const noise = ctx.createBufferSource(); noise.buffer = buf; noise.loop = true;
  const band = ctx.createBiquadFilter(); band.type = "bandpass"; band.frequency.value = 300; band.Q.value = 0.9;
  const wind = ctx.createGain(); wind.gain.value = 0.035;
  noise.connect(band); band.connect(wind); wind.connect(master); noise.start();

  // night: crickets
  const cr = ctx.createOscillator(); cr.type = "sine"; cr.frequency.value = 4300;
  const crAm = ctx.createGain(); crAm.gain.value = 0; const crLfo = ctx.createOscillator(); crLfo.type = "square"; crLfo.frequency.value = 23;
  const crLfoG = ctx.createGain(); crLfoG.gain.value = 0.5; crLfo.connect(crLfoG); crLfoG.connect(crAm.gain);
  const crSlow = ctx.createOscillator(); crSlow.frequency.value = 0.7; const crSlowG = ctx.createGain(); crSlowG.gain.value = 0.5; crSlow.connect(crSlowG); crSlowG.connect(crAm.gain);
  const crickets = ctx.createGain(); crickets.gain.value = 0;
  cr.connect(crAm); crAm.connect(crickets); crickets.connect(master); cr.start(); crLfo.start(); crSlow.start();

  // a soft chord under everything; its root moves with the chapter
  const pad = ctx.createGain(); pad.gain.value = 0.0; const padLp = ctx.createBiquadFilter(); padLp.type = "lowpass"; padLp.frequency.value = 500;
  const oscs = [1, 1.5, 2.005, 3].map((m) => { const o = ctx.createOscillator(); o.type = m > 2.5 ? "sine" : "triangle"; o.frequency.value = 110 * m; const g = ctx.createGain(); g.gain.value = m > 2.5 ? 0.12 : 0.3; o.connect(g); g.connect(padLp); o.start(); return { o, m }; });
  padLp.connect(pad); pad.connect(master); pad.connect(wet.in);

  const A = { ctx, master, on: false, day: 0, last: {}, moved: 0, lastPluck: 0 };
  A.note = (freq, vol = 0.07, dur = 2.4, pan = 0, type = "sine") => {
    const t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain(), p = ctx.createStereoPanner();
    o.type = type; o.frequency.value = freq; p.pan.value = Math.max(-1, Math.min(1, pan));
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(p); p.connect(bus); o.start(t); o.stop(t + dur + 0.1);
  };
  A.tick = (freq = 1800, vol = 0.03) => A.note(freq, vol, 0.09, 0, "triangle");
  A.bird = () => {
    const t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain(), p = ctx.createStereoPanner();
    const f = 2200 + Math.random() * 1800, n = 2 + ((Math.random() * 3) | 0); p.pan.value = Math.random() * 1.6 - 0.8;
    o.frequency.setValueAtTime(f, t); g.gain.setValueAtTime(0, t);
    for (let s = 0; s < n; s++) { const a = t + s * 0.13; o.frequency.setValueAtTime(f, a); o.frequency.exponentialRampToValueAtTime(f * (1.25 + Math.random() * 0.3), a + 0.07);
      g.gain.linearRampToValueAtTime(0.085, a + 0.02); g.gain.linearRampToValueAtTime(0, a + 0.1); }
    o.connect(g); g.connect(p); p.connect(bus); o.start(t); o.stop(t + n * 0.13 + 0.2);
  };
  A.scale = () => (A.day > 0.5 ? SCALE_DAY : SCALE_NIGHT);
  // called every frame with where the page is
  A.update = (s) => {
    const t = ctx.currentTime; A.day = s.day;
    wind.gain.setTargetAtTime(0.035 + Math.min(1, s.speed) * 0.2, t, 0.35);
    band.frequency.setTargetAtTime(300 + Math.min(1, s.speed) * 700 + s.day * 80, t, 0.4);
    crickets.gain.setTargetAtTime((1 - s.day) * 0.016, t, 0.8);
    pad.gain.setTargetAtTime(0.06, t, 1.5);
    padLp.frequency.setTargetAtTime(380 + s.day * 700 + s.map * 900, t, 0.8);
    const root = ROOTS[s.chapter] || 110;
    oscs.forEach(({ o, m }) => o.frequency.setTargetAtTime(root * (m === 1.5 && s.day < 0.5 ? 1.498 : m), t, 0.6));
    // the map blooms as an upward run of notes
    const step = Math.floor(s.map * 14);
    if (A.last.step !== undefined && step > A.last.step) A.note(A.scale()[step % 10] * (step > 9 ? 2 : 1), 0.06, 1.8, (step % 5) / 2.5 - 1);
    A.last.step = step;
    // typing and menu changes click softly
    if (A.last.typed !== undefined && s.typed !== A.last.typed) A.tick(1500 + (s.typed % 5) * 120, 0.018);
    A.last.typed = s.typed;
    if (A.last.menu !== undefined && s.menu !== A.last.menu) A.note(A.scale()[2 + s.menu], 0.06, 1.2);
    A.last.menu = s.menu;
    if (A.last.chapter !== undefined && s.chapter !== A.last.chapter) { A.note(root * 2, 0.07, 3.5); A.note(root * 3, 0.05, 3.5, 0.4); }
    A.last.chapter = s.chapter;
  };
  A.timer = setInterval(() => {
    if (!A.on) return;
    if (A.day > 0.5) { if (Math.random() < 0.7) A.bird(); if (Math.random() < 0.25) { const sc = A.scale(); A.note(sc[(Math.random() * sc.length) | 0] * 2, 0.07, 4, Math.random() * 1.4 - 0.7); } }
    else if (Math.random() < 0.4) { const sc = A.scale(); A.note(sc[(Math.random() * sc.length) | 0] * (Math.random() < 0.4 ? 2 : 1), 0.1, 5, Math.random() * 1.4 - 0.7); }
  }, 2300);
  return A;
}
soundBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!audio) audio = startAudio();
  audio.on = !audio.on;
  audio.ctx.resume();
  audio.master.gain.cancelScheduledValues(audio.ctx.currentTime);
  audio.master.gain.setTargetAtTime(audio.on ? 0.6 : 0, audio.ctx.currentTime, 0.4);
  soundBtn.setAttribute("aria-pressed", String(audio.on));
});
// moving across the field plucks notes: left is low, right is high
addEventListener("pointermove", (e) => {
  if (!audio || !audio.on || e.pointerType !== "mouse") return;
  audio.moved += Math.hypot(e.movementX, e.movementY);
  const now = performance.now();
  if (audio.moved > 110 && now - audio.lastPluck > 70) {
    audio.moved = 0; audio.lastPluck = now;
    const x = e.clientX / innerWidth, sc = audio.scale();
    const idx = Math.min(sc.length - 1, Math.floor(x * sc.length));
    audio.note(sc[idx] * (e.clientY < innerHeight * 0.4 ? 2 : 1), 0.05, 1.6, x * 2 - 1, "triangle");
  }
});
addEventListener("pointerdown", (e) => {
  if (!audio || !audio.on) return;
  const x = e.clientX / innerWidth, sc = audio.scale(), i0 = Math.min(sc.length - 3, Math.floor(x * (sc.length - 2)));
  [0, 2, 4].forEach((k, n) => setTimeout(() => audio.note(sc[Math.min(sc.length - 1, i0 + k)], 0.07, 3, x * 2 - 1), n * 70));
});
$$("a, button, summary, .tiltable, .run, .acard").forEach((el) => el.addEventListener("pointerenter", () => { if (audio && audio.on) audio.tick(1300 + Math.random() * 900, 0.022); }));

addEventListener("resize", measure);
document.fonts?.ready.then(measure);
measure();
if (q.has("y")) { history.scrollRestoration = "manual"; scrollTo(0, docH * parseFloat(q.get("y"))); }
requestAnimationFrame(frame);

// Download buttons fetch the newest published installer straight from GitHub releases
// (pre-releases included). If GitHub can't be reached, they open the releases page.
(async () => {
  const links = $$(".inst-dl, .cta");
  try {
    const res = await fetch("https://api.github.com/repos/kuzeyatay/breadboard/releases?per_page=10", { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) return;
    for (const rel of await res.json()) {
      if (rel.draft) continue;
      const exe = rel.assets.find((a) => /setup.*\.exe$/i.test(a.name)) || rel.assets.find((a) => /\.exe$/i.test(a.name));
      if (!exe) continue;
      links.forEach((a) => { a.href = exe.browser_download_url; a.removeAttribute("target"); });
      return;
    }
  } catch {}
})();
