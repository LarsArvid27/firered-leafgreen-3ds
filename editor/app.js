// The model editor's page. Its geometry is shapes.js (= voxel_edit.py).
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import * as S from "./shapes.js";

const $ = (id) => document.getElementById(id);
const clone = (o) => JSON.parse(JSON.stringify(o));

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

// Where the models come from: the local server (server.py), or in the web
// editor the page's own worker (web.js sets window.EDITOR_BACKEND)
const http = {
  status: () => api("/api/status"),
  models: () => api("/api/models"),
  model: (n) => api("/api/model/" + n),
  artURL: async (n) => `/api/art/${n}.png?t=${Date.now()}`,
  scene: (n) => api("/api/scene/" + n),
  save: async (n, data) => (await api("/api/save/" + n, { data })).data,
  revert: (n) => api("/api/revert/" + n, {}),
  check: (n, data) => api("/api/check/" + n, { data }),
  create: (name, layout, rect) => api("/api/new", { name, layout, rect }),
  layouts: () => api("/api/layouts"),
  layoutURL: async (lid) => `/api/layout/${lid}.png`,
  start: async (say) => {
    for (;;) {
      let st;
      try { st = await api("/api/status"); } catch (e) { st = { status: "waiting for the server" }; }
      say(st.error ? "Failed: " + st.error : "Loading: " + st.status);
      if (st.ready) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
  },
};
const backend = window.EDITOR_BACKEND || http;

function toast(msg, ms = 2200) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), ms);
}

function loadImage(src) {
  return new Promise((ok, bad) => {
    const im = new Image();
    im.onload = () => ok(im);
    im.onerror = bad;
    im.src = src;
  });
}

const pretty = (lid) => (lid || "").replace(/^LAYOUT_/, "").toLowerCase().split("_")
  .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

// ── state ──────────────────────────────────────────────────────────────
let models = [];
let filter = "all";
let cur = null;            // {name, info, data, img, canvas, tex, dirty}
let sel = { part: -1, face: null };
let undoStack = [], redoStack = [];
const cache = {};          // other models in the game view: name -> {data, img, tex, geom}

// ── texture: the art and the colours the faces are painted with ───────
function makeCanvas(img, data) {
  const W = img.width, H = img.height;
  const lay = S.colourLayout(W, H, data);
  const c = document.createElement("canvas");
  c.width = W;
  c.height = lay.height;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  lay.cols.forEach((col) => {
    const [u, v] = lay.uv[col];
    g.fillStyle = col;
    g.fillRect(u - 1, v - 1, 2, 2);
  });
  return c;
}

function makeTexture(canvas) {
  const t = new THREE.CanvasTexture(canvas);
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.flipY = false;
  t.colorSpace = THREE.NoColorSpace;
  return t;
}

function makeMaterial(tex) {
  return new THREE.MeshBasicMaterial({ map: tex, vertexColors: true, alphaTest: 0.5, side: THREE.DoubleSide });
}

function makeGeometry(data, W, H, gba = false) {
  const a = S.buildArrays(data, W, H, gba);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(a.pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(a.uv, 2));
  g.setAttribute("color", new THREE.Float32BufferAttribute(a.col, 3));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return { geom: g, owner: a.owner };
}

// ── the editor's 3D view (units: the model's pixels) ───────────────────
const vp = $("viewport");
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.setPixelRatio(window.devicePixelRatio);
vp.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1b1e24);
const camera = new THREE.PerspectiveCamera(35, 1, 1, 8000);
camera.position.set(80, 90, 160);
const modelGroup = new THREE.Group();
const helpers = new THREE.Group();
scene.add(modelGroup, helpers);
let editMesh = null, editOwner = [];
let groundMesh = null;
let hiMesh = null, hiBox = null;

// our pointer handler first: a face dragged is ours, not the orbit's
const drag = { on: false };
renderer.domElement.addEventListener("pointerdown", onPointerDown);
const controls = new OrbitControls(camera, renderer.domElement);
controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
controls.enableDamping = false;
controls.zoomSpeed = 1.2;
renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault());

function resize() {
  const w = vp.clientWidth, h = vp.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(vp);

(function loop() {
  requestAnimationFrame(loop);
  controls.update();
  renderer.render(scene, camera);
  renderGame();
})();

function modelBounds() {
  if (!cur) return [[0, 0, 0], [16, 16, 16]];
  const [w, h] = cur.info.cells;
  const lo = [0, 0, 0], hi = [w * 16, 16, h * 16];
  for (const p of cur.data.parts) {
    try {
      const [a, b] = S.bounds(p);
      for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], a[i]); hi[i] = Math.max(hi[i], b[i]); }
    } catch (e) { /* an empty part */ }
  }
  return [lo, hi];
}

function setView(kind) {
  const [lo, hi] = modelBounds();
  const c = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2);
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 32);
  const d = size * 2.2;
  const dir = { front: [0, 0.35, 1], side: [1, 0.35, 0], top: [0, 1, 0.001], free: [0.8, 0.9, 1.1] }[kind];
  const v = new THREE.Vector3(...dir).normalize().multiplyScalar(d);
  controls.target.copy(c);
  camera.position.copy(c).add(v);
  camera.updateProjectionMatrix();
}

function rebuildHelpers() {
  helpers.clear();
  if (!cur) return;
  const [w, h] = cur.info.cells;
  const pts = [];
  const pad = 2;
  for (let i = -pad; i <= w + pad; i++) pts.push(i * 16, 0.05, -pad * 16, i * 16, 0.05, (h + pad) * 16);
  for (let j = -pad; j <= h + pad; j++) pts.push(-pad * 16, 0.05, j * 16, (w + pad) * 16, 0.05, j * 16);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  helpers.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x5a6070, transparent: true, opacity: 0.45 })));
  const r = [0, 0.1, 0, w * 16, 0.1, 0, w * 16, 0.1, h * 16, 0, 0.1, h * 16];
  const g2 = new THREE.BufferGeometry();
  g2.setAttribute("position", new THREE.Float32BufferAttribute(r, 3));
  helpers.add(new THREE.LineLoop(g2, new THREE.LineBasicMaterial({ color: 0xff7a45 })));
  if (groundMesh) helpers.add(groundMesh);
}

function rebuildEditMesh() {
  if (editMesh) { modelGroup.remove(editMesh); editMesh.geometry.dispose(); }
  editMesh = null;
  if (!cur) return;
  const { geom, owner } = makeGeometry(cur.data, cur.img.width, cur.img.height);
  editOwner = owner;
  editMesh = new THREE.Mesh(geom, cur.mat);
  modelGroup.add(editMesh);
  rebuildHighlight();
}

function rebuildHighlight() {
  try { placeRings(); } catch (e) { /* the rings are not made yet */ }
  if (hiMesh) { modelGroup.remove(hiMesh); hiMesh.geometry.dispose(); hiMesh = null; }
  if (hiBox) { modelGroup.remove(hiBox); hiBox = null; }
  if (!cur || sel.part < 0 || !cur.data.parts[sel.part]) return;
  const part = cur.data.parts[sel.part];
  try {
    const [lo, hi] = S.bounds(part);
    const box = new THREE.Box3(new THREE.Vector3(...lo), new THREE.Vector3(...hi));
    box.expandByScalar(0.3);
    hiBox = new THREE.Box3Helper(box, 0xff7a45);
    modelGroup.add(hiBox);
  } catch (e) { /* none */ }
  if (sel.face == null) return;
  const pos = [];
  const lift = 0.15;
  for (const [pi, key] of selFaces()) {
    const f = faceOf(cur.data.parts[pi], key);
    if (!f) continue;
    for (const poly of f.hiPolys || [f.pts]) {
      for (const t of S.triangulate(poly, f.n)) for (const i of t) pos.push(poly[i][0] + f.n[0] * lift, poly[i][1] + f.n[1] * lift, poly[i][2] + f.n[2] * lift);
    }
  }
  if (!pos.length) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  hiMesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
    color: 0xffd24a, transparent: true, opacity: 0.38, side: THREE.DoubleSide, depthWrite: false,
  }));
  modelGroup.add(hiMesh);
}

// ── picking and dragging ───────────────────────────────────────────────
const ray = new THREE.Raycaster();
function pick(e) {
  if (!editMesh) return null;
  const r = renderer.domElement.getBoundingClientRect();
  const m = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(m, camera);
  const hit = ray.intersectObject(editMesh, false)[0];
  if (!hit) return null;
  const [pi, key] = editOwner[hit.faceIndex];
  return { pi, key, point: hit.point };
}

function screenOf(v) {
  const p = v.clone().project(camera);
  const r = renderer.domElement.getBoundingClientRect();
  return [(p.x + 1) / 2 * r.width, (1 - p.y) / 2 * r.height];
}

function onPointerDown(e) {
  if (e.button !== 0 || !cur) return;
  if (rot.on && tc.axis !== null) return;   // a ring is grabbed: the rings turn it
  const h = pick(e);
  if (!h) return;          // the empty view: the orbit turns it
  e.preventDefault();
  controls.enabled = false;
  if (knife.on) {
    startKnife(e, h);
    return;
  }
  if (e.ctrlKey || e.metaKey) {
    // Ctrl (Cmd) + drag: pull a new part out of the face
    const made = extrudeFace(h.pi, h.key, 1, true);
    if (made) { startDepthDrag(e, made.pi, made.key, made.before); return; }
    controls.enabled = true;
    return;
  }
  if (e.shiftKey) {
    selectFace(h.pi, h.key, true);
    window.addEventListener("pointerup", () => { controls.enabled = true; }, { once: true });
    return;
  }
  selectFace(h.pi, h.key);
  const part = cur.data.parts[h.pi];
  if (part.type === "prism" && splitKey(h.key)[0] === "cap" && !e.altKey) {
    startDepthDrag(e, h.pi, h.key, JSON.stringify(cur.data));
    return;
  }
  const f = faceOf(part, h.key);
  const dom = (n) => [0, 1, 2].reduce((b, i) => (Math.abs(n[i]) > Math.abs(n[b]) ? i : b), 0);
  const move = e.altKey || part.type === "mesh";
  // pushing a face: along the part's own axis (it may be turned); moving the
  // part: along the world's axis the face looks along
  const lf = S.localFaces(part).find((x) => x.key === splitKey(h.key)[0]) || f;
  const ax = move ? dom(f.n) : dom(lf.n);
  const sign = (move ? f.n : lf.n)[ax] >= 0 ? 1 : -1;
  const v = [0, 0, 0]; v[ax] = sign * 10;
  const wv = move ? v : S.rotator(part).n(v);
  const a = screenOf(h.point), b = screenOf(h.point.clone().add(new THREE.Vector3(...wv)));
  const dir = [b[0] - a[0], b[1] - a[1]];
  const len2 = dir[0] * dir[0] + dir[1] * dir[1];
  Object.assign(drag, {
    on: true, moved: false, x: e.clientX, y: e.clientY, dir, len2, ax, sign,
    move, before: JSON.stringify(cur.data), orig: clone(part), d: 0,
  });
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd, { once: true });
}

// ── the rotation rings: turn a part freely about any axis ──────────────
// The rings stand at the point the part turns about; dragging one turns the
// part about that axis (Shift: 15° at a time). A part turned 45° at a time
// becomes freely turned the first time a ring turns it.
const rot = { on: false, obj: new THREE.Object3D(), part: -1 };
scene.add(rot.obj);
const tc = new TransformControls(camera, renderer.domElement);
tc.setMode("rotate");
tc.setSpace("world");
tc.setSize(1.4);
const tcHelper = tc.getHelper();
scene.add(tcHelper);
tcHelper.visible = false;
tc.enabled = false;
tc.addEventListener("dragging-changed", (e) => {
  controls.enabled = !e.value;
  if (e.value) {
    const p = selPart();
    if (!p) return;
    snapshot();
    rot.before = undoStack[undoStack.length - 1];
    toQuat(p);
    rot.obj.quaternion.set(...p.quat);
  } else {
    changed();
  }
});
tc.addEventListener("objectChange", () => {
  const p = selPart();
  if (!p || !tc.dragging) return;
  setQuat(p, rot.obj.quaternion.clone());
  changed({ quiet: true });
});
function setQuat(p, q) {
  q.normalize();
  const r = (v) => Math.round(v * 1e6) / 1e6;
  if (Math.abs(q.w) > 0.9999999) { delete p.quat; return; }
  p.quat = [r(q.x), r(q.y), r(q.z), r(q.w)];
}
// a part turned 45° at a time, as a free turn: the same turn, the same point
function toQuat(p) {
  if (p.quat) return;
  const r0 = S.rotator(p);
  const [lo, hi] = S.localBounds(p);
  const t = S.turnOf(p);
  const q = new THREE.Quaternion();
  if (t) q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -(p.turn || 0) * Math.PI / 180);
  p.pivot3 = [t ? t[2] : (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, t ? t[3] : (lo[2] + hi[2]) / 2];
  delete p.turn; delete p.pivot;
  p.quat = [q.x, q.y, q.z, q.w];
  void r0;
}
function setRotate(on) {
  rot.on = on;
  $("btn-rotate").classList.toggle("on", on);
  if (on && knife.on) setKnife(false);
  placeRings();
}
function placeRings() {
  const p = selPart();
  const show = rot.on && !!p;
  tc.enabled = show;
  tcHelper.visible = show;
  if (!show) { tc.detach(); return; }
  if (tc.dragging) return;
  const r = S.rotator(p);
  let pv = r.pivot;
  if (!pv) {
    const [lo, hi] = S.localBounds(p);
    const t = S.turnOf(p);
    pv = [t ? t[2] : (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, t ? t[3] : (lo[2] + hi[2]) / 2];
  }
  rot.obj.position.set(...pv);
  if (p.quat) rot.obj.quaternion.set(...p.quat);
  else if (p.turn) rot.obj.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -p.turn * Math.PI / 180);
  else rot.obj.quaternion.identity();
  rot.obj.updateMatrixWorld();
  if (tc.object !== rot.obj) tc.attach(rot.obj);
}
window.addEventListener("keydown", (e) => { if (e.key === "Shift") tc.setRotationSnap(Math.PI / 12); });
window.addEventListener("keyup", (e) => { if (e.key === "Shift") tc.setRotationSnap(null); });

// ── the knife: draw a line over a face to cut it there ─────────────────
// Its line is laid across the face's left-right or top-bottom, whichever way
// it was drawn more, at the pixel where it was drawn (a split face's cuts).
const knife = { on: false, drag: null, line: null, help: $("vp-help-knife").innerHTML };
function setKnife(on) {
  knife.on = on;
  if (on && rot.on) setRotate(false);
  $("btn-knife").classList.toggle("on", on);
  renderer.domElement.style.cursor = on ? "crosshair" : "";
  $("vp-help-knife").hidden = !on;
  $("vp-help-knife").innerHTML = knife.help;
  $("vp-help").hidden = on;
  clearKnifeLine();
}
function clearKnifeLine() {
  if (knife.line) { modelGroup.remove(knife.line); knife.line.geometry.dispose(); knife.line = null; }
}
function knifeFrame(part, key) {
  const [b] = splitKey(key);
  const f = S.shapeFaces(part).find((x) => x.key === b);
  if (!f) return null;
  // the cut is measured on the face as its texture lies, before any turn
  const r = S.rotator(part);
  const lf = L(f);
  const [right, up] = S.frame(lf.n);
  const p2 = lf.pts.map((p) => [S.dot(p, right), S.dot(p, up)]);
  const s0 = Math.min(...p2.map((p) => p[0])), s1 = Math.max(...p2.map((p) => p[0]));
  const t0 = Math.min(...p2.map((p) => p[1])), t1 = Math.max(...p2.map((p) => p[1]));
  const d = S.dot(lf.pts[0], lf.n);
  const at = (sp, tp) => new THREE.Vector3(...r.fwd([0, 1, 2].map((k) => sp * right[k] + tp * up[k] + d * lf.n[k])))
    .add(new THREE.Vector3(...f.n).multiplyScalar(0.3));
  return { f, b, right, up, s0, s1, t0, t1, d, at, inv: r.inv, rn: r.n,
    plane: new THREE.Plane(new THREE.Vector3(...f.n), -S.dot(f.pts[0], f.n)) };
}
function knifeCut(fr, a, b) {
  // the cut the line from a to b (points on the face's plane) makes
  const la = fr.inv([a.x, a.y, a.z]), lb = fr.inv([b.x, b.y, b.z]);
  const sa = S.dot(la, fr.right), ta = S.dot(la, fr.up);
  const sb = S.dot(lb, fr.right), tb = S.dot(lb, fr.up);
  if (Math.abs(sb - sa) >= Math.abs(tb - ta)) {
    // drawn across: a line from left to right, so many pixels from the top
    const v = Math.round(fr.t1 - (ta + tb) / 2);
    return { axis: 1, v, ends: [fr.at(fr.s0, fr.t1 - v), fr.at(fr.s1, fr.t1 - v)] };
  }
  const v = Math.round((sa + sb) / 2 - fr.s0);
  return { axis: 0, v, ends: [fr.at(fr.s0 + v, fr.t0), fr.at(fr.s0 + v, fr.t1)] };
}
function startKnife(e, h) {
  const part = cur.data.parts[h.pi];
  const fr = knifeFrame(part, h.key);
  if (!fr) { controls.enabled = true; return; }
  selectFace(h.pi, h.key);
  knife.drag = { fr, a: h.point.clone(), b: h.point.clone(), pi: h.pi, key: h.key };
  const mv = (ev) => {
    const r = renderer.domElement.getBoundingClientRect();
    const m = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(m, camera);
    const p = new THREE.Vector3();
    if (!ray.ray.intersectPlane(fr.plane, p)) return;
    knife.drag.b = p;
    const cut = knifeCut(fr, knife.drag.a, p);
    clearKnifeLine();
    // a red strip a pixel wide where the cut goes (a GL line is too thin)
    const w = new THREE.Vector3(...fr.rn(cut.axis ? fr.up : fr.right)).multiplyScalar(0.5);
    const [e0, e1] = cut.ends;
    const q = [e0.clone().sub(w), e1.clone().sub(w), e1.clone().add(w), e0.clone().add(w)];
    const g = new THREE.BufferGeometry().setFromPoints([q[0], q[1], q[2], q[0], q[2], q[3]]);
    knife.line = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0xff3b3b, depthTest: false, side: THREE.DoubleSide }));
    knife.line.renderOrder = 10;
    modelGroup.add(knife.line);
    $("vp-help-knife").textContent = cut.axis ? `Cut ─ ${cut.v} px from the top` : `Cut │ ${cut.v} px from the left`;
  };
  const up = () => {
    window.removeEventListener("pointermove", mv);
    controls.enabled = true;
    const d = knife.drag;
    knife.drag = null;
    clearKnifeLine();
    setKnife(true);
    if (!d || d.a.distanceTo(d.b) < 2) return;      // a click, not a line
    const cut = knifeCut(d.fr, d.a, d.b);
    const size = cut.axis ? d.fr.t1 - d.fr.t0 : d.fr.s1 - d.fr.s0;
    if (cut.v <= 0 || cut.v >= size) return;
    const whole = baseTex(cur.data.parts[d.pi], d.fr.b);
    const cuts = whole.mode === "split" ? clone(whole.cuts || [[], []]) : [[], []];
    cuts[cut.axis].push(cut.v);
    setCuts(cuts[0], cuts[1]);
  };
  window.addEventListener("pointermove", mv);
  window.addEventListener("pointerup", up, { once: true });
}

function onDragMove(e) {
  if (!drag.on || drag.len2 < 1) return;
  const mx = e.clientX - drag.x, my = e.clientY - drag.y;
  const d = Math.round(((mx * drag.dir[0] + my * drag.dir[1]) / drag.len2) * 10 / (e.shiftKey ? 4 : 1)) * (e.shiftKey ? 4 : 1);
  if (d === drag.d) return;
  drag.d = d;
  drag.moved = true;
  const part = cur.data.parts[sel.part];
  const o = drag.orig, ax = drag.ax, s = drag.sign;
  if (drag.depth) {
    // a pulled-out face: how far it comes out
    part.depth = Math.max(1, o.depth + d);
  } else if (part.type === "mesh" || part.type === "prism" || drag.move) {
    shiftPart(part, o, ax, d * s);
  } else {
    part.min = o.min.slice(); part.max = o.max.slice();
    if (s > 0) part.max[ax] = Math.max(o.min[ax] + 1, o.max[ax] + d);
    else part.min[ax] = Math.min(o.max[ax] - 1, o.min[ax] - d);
  }
  changed({ quiet: true });
}

function onDragEnd() {
  window.removeEventListener("pointermove", onDragMove);
  controls.enabled = true;
  if (drag.on && drag.moved) {
    undoStack.push(drag.before);
    redoStack = [];
    changed();
  }
  drag.on = false;
  drag.depth = false;
}

// ── edits ──────────────────────────────────────────────────────────────
function snapshot() {
  undoStack.push(JSON.stringify(cur.data));
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
}

let pendingGame = 0;
function changed(opt = {}) {
  if (!cur) return;
  cur.dirty = true;
  const cols = S.colourList(cur.data).join(",");
  if (cols !== cur.cols) {
    // a new colour: the texture grows a row, so it is a new texture
    cur.cols = cols;
    cur.canvas = makeCanvas(cur.img, cur.data);
    cur.tex.dispose();
    cur.mat.dispose();
    cur.tex = makeTexture(cur.canvas);
    cur.mat = makeMaterial(cur.tex);
  }
  rebuildEditMesh();
  if (!opt.quiet) renderPanel();
  else renderPartFields();
  cancelAnimationFrame(pendingGame);
  pendingGame = requestAnimationFrame(() => { rebuildGameSelf(); renderGba(); drawArt(); });
  updateTitle();
}

function undo() {
  if (!cur || !undoStack.length) return;
  redoStack.push(JSON.stringify(cur.data));
  cur.data = JSON.parse(undoStack.pop());
  if (sel.part >= cur.data.parts.length) sel = { part: cur.data.parts.length - 1, face: null };
  changed();
}
function redo() {
  if (!cur || !redoStack.length) return;
  undoStack.push(JSON.stringify(cur.data));
  cur.data = JSON.parse(redoStack.pop());
  changed();
}

function selectFace(pi, key, add = false) {
  if (key != null && cur) {
    const f = faceOf(cur.data.parts[pi], key);
    if (f) key = f.key;      // a fused piece stands for its group
  }
  if (add && sel.face != null) {
    // Shift+click: one more face, or one less
    const more = (sel.more || []).filter(([a, b]) => !(a === pi && b === key));
    if (more.length === (sel.more || []).length && !(pi === sel.part && key === sel.face)) more.push([pi, key]);
    sel.more = more;
    rebuildHighlight();
    renderPanel();
    return;
  }
  sel = { part: pi, face: key, more: [] };
  rebuildHighlight();
  renderPanel();
  drawArt();
}

function selPart() { return cur && sel.part >= 0 ? cur.data.parts[sel.part] : null; }
// a face, or one cell of a split face ("front|1,0"): its corners, look and texture
function splitKey(key) {
  const i = String(key).indexOf("|");
  return i < 0 ? [String(key), null] : [key.slice(0, i), key.slice(i + 1)];
}
function baseTex(p, b) {
  return (p.type === "mesh" ? p.faces[+b].tex : (p.faces || {})[b]) || { mode: "proj" };
}
function writeBase(p, b, t) {
  if (p.type === "mesh") p.faces[+b].tex = t;
  else { p.faces = p.faces || {}; p.faces[b] = t; }
}
// a face as its texture sees it: before its part is turned (shapes.js lpts, ln)
const L = (f) => ({ ...f, pts: f.lpts || f.pts, n: f.ln || f.n });

function faceOf(p, key) {
  if (!p || key == null) return null;
  const [b, c] = splitKey(key);
  const f = S.shapeFaces(p).find((x) => x.key === b);
  if (!f) return null;
  if (!c) return f;
  if (f.tex.mode !== "split") return null;
  const r = S.rotator(p);
  const lf = L(f);
  const info = S.splitCells(lf.pts, lf.n, f.tex);
  const grp = (f.tex.groups || []).find((g) => g.includes(c));
  if (grp) {
    // pieces fused into one: picked, textured and lit up together
    const head = grp[0];
    const cells = info.cells.filter((x) => grp.includes(x.cell));
    if (!cells.length) return null;
    const box = groupBox(lf, info, grp);
    return { key: `${b}|${head}`, base: b, cell: head, group: grp, pts: box.map(r.fwd), lpts: box,
      n: f.n, ln: lf.n, tex: (f.tex.group_tex || {})[head] || (f.tex.cells || {})[head] || { mode: "proj" },
      parent: f, hiPolys: cells.map((x) => x.pts.map(r.fwd)) };
  }
  const cell = info.cells.find((x) => x.cell === c);
  if (!cell) return null;
  return { key, base: b, cell: c, pts: cell.pts.map(r.fwd), lpts: cell.pts, n: f.n, ln: lf.n,
    tex: (f.tex.cells || {})[c] || { mode: "proj" }, parent: f };
}
// the box round some pieces of a split face, its corners in the face's plane
function groupBox(f, info, cells) {
  const ij = cells.map((c) => c.split(",").map(Number));
  const i0 = Math.min(...ij.map((v) => v[0])), i1 = Math.max(...ij.map((v) => v[0]));
  const j0 = Math.min(...ij.map((v) => v[1])), j1 = Math.max(...ij.map((v) => v[1]));
  const [right, up] = S.frame(f.n);
  const p2 = f.pts.map((p) => [S.dot(p, right), S.dot(p, up)]);
  const s0 = Math.min(...p2.map((p) => p[0])), t1 = Math.max(...p2.map((p) => p[1]));
  const d = S.dot(f.pts[0], f.n);
  const at = (sp, tp) => [0, 1, 2].map((k) => sp * right[k] + tp * up[k] + d * f.n[k]);
  const sa = s0 + info.xs[i0], sb = s0 + info.xs[i1 + 1], ta = t1 - info.ys[j0], tb = t1 - info.ys[j1 + 1];
  return [at(sa, ta), at(sb, ta), at(sb, tb), at(sa, tb)];
}
// the pieces of a fused group drawn from the group's texture, each its part of it
function spreadGroup(f, whole, grp) {
  f = L(f);
  const info = S.splitCells(f.pts, f.n, whole);
  const box = groupBox(f, info, grp);
  const t = whole.group_tex[grp[0]];
  whole.cells = whole.cells || {};
  for (const c of info.cells) if (grp.includes(c.cell)) whole.cells[c.cell] = S.pieceTex(t, box, f.n, c.pts);
}
function faceLabel(key) {
  const [b, c] = splitKey(key);
  const name = FACE_LABEL[b] || (b.startsWith("side_") ? `Side ${+b.slice(5) + 1}` : `#${+b + 1}`);
  if (!c) return name;
  const [i, j] = c.split(",").map(Number);
  return `${name}, piece ${i + 1}–${j + 1}`;
}
function selFace() {
  return faceOf(selPart(), sel.face);
}

// every face picked: the one clicked, and those Shift+clicked with it
function selFaces() {
  const out = [];
  if (sel.part >= 0 && sel.face != null) out.push([sel.part, sel.face]);
  for (const [pi, key] of sel.more || []) {
    if (cur.data.parts[pi] && !out.some(([a, b]) => a === pi && b === key)) out.push([pi, key]);
  }
  return out;
}

function setTex(newTex, all = false) {
  const p0 = selPart();
  if (!p0) return;
  snapshot();
  const apply = (p, key) => applyTex(p, key, newTex);
  if (all) S.shapeFaces(p0).forEach((f) => apply(p0, f.key));
  else for (const [pi, key] of selFaces()) apply(cur.data.parts[pi], key);
  changed();
}

// the arrow keys moving the area a face shows, a pixel at a time, its size
// kept (the "Arrow keys move the area" toggle): every face picked, each its
// own area; a face showing the drawing first takes the area it showed
let areaKeys = false;
function moveArea(dx, dy) {
  const picked = selFaces();
  if (!picked.length) return toast("Pick a face first");
  const W = cur.img.width, H = cur.img.height;
  snapshot();
  for (const [pi, key] of picked) {
    const p = cur.data.parts[pi];
    const f = faceOf(p, key);
    if (!f || f.tex.mode === "none" || f.tex.mode === "colour" || f.tex.mode === "split") continue;
    const t = f.tex.mode === "rect" ? clone(f.tex) : { mode: "rect", rect: defaultRect(f), rot: 0, flip: false };
    const [u0, v0, u1, v1] = t.rect;
    const w = u1 - u0, h = v1 - v0;
    const nu = Math.max(0, Math.min(W - w, u0 + dx)), nv = Math.max(0, Math.min(H - h, v0 + dy));
    t.rect = [nu, nv, nu + w, nv + h];
    applyTex(p, f.key, t);
  }
  changed({ quiet: true });
  renderPanel();
  drawArt();
}

function applyTex(p, key, newTex) {
  {
    const [b, c] = splitKey(key);
    const whole = baseTex(p, b);
    if (c) {
      // one piece of a split face: its own texture, the face's look and tag
      if (whole.mode !== "split") return;
      const t = clone(newTex);
      delete t.tag; delete t.shade;
      if (t.mode === "split") return;      // no split inside a split
      whole.cells = whole.cells || {};
      const grp = (whole.groups || []).find((g) => g.includes(c));
      if (grp) {
        whole.group_tex = whole.group_tex || {};
        whole.group_tex[grp[0]] = t;
        spreadGroup(S.shapeFaces(p).find((x) => x.key === b), whole, grp);
      } else whole.cells[c] = t;
      writeBase(p, b, whole);
      return;
    }
    if (whole.mode === "split" && newTex.mode !== "split" && !("shade" in newTex && Object.keys(newTex).length === 2)) {
      // a split face picked whole: every piece of it gets the texture
      const t = clone(newTex);
      delete t.tag; delete t.shade;
      const lf = L(S.shapeFaces(p).find((x) => x.key === b));
      for (const cell of S.splitCells(lf.pts, lf.n, whole).cells) {
        whole.cells = whole.cells || {};
        whole.cells[cell.cell] = clone(t);
      }
      if (newTex.shade !== undefined) whole.shade = newTex.shade;
      writeBase(p, b, whole);
      return;
    }
    const old = whole;
    const t = clone(newTex);
    if (old.tag) t.tag = old.tag;
    if (old.shade !== undefined && t.shade === undefined && newTex.shade === undefined) t.shade = old.shade;
    if (old.mode === "uv") {
      p._orig = p._orig || {};
      if (!p._orig[key]) p._orig[key] = clone(old);
    }
    writeBase(p, b, t);
  }
}

// ── splitting a face into pieces, each with its own texture ────────────
// the split face of the face or piece picked: [part, base key, face, its tex]
function splitTarget() {
  const p = selPart();
  const f = selFace();
  if (!p || !f) return null;
  const b = f.base || f.key;
  const face = S.shapeFaces(p).find((x) => x.key === b);
  return [p, b, face, baseTex(p, b)];
}

// the pieces of a split face after its cuts change: each new piece takes the
// texture of the old piece under its middle
function recut(face, old, cuts) {
  face = L(face);
  const oldSplit = old.mode === "split" ? old : { mode: "split", cuts: [[], []], cells: { "0,0": old } };
  const before = S.splitCells(face.pts, face.n, oldSplit);
  const t = { mode: "split", cuts, cells: {} };
  if (old.tag) t.tag = old.tag;
  if (old.shade !== undefined) t.shade = old.shade;
  const after = S.splitCells(face.pts, face.n, t);
  const find = (xs, v) => { let k = 0; while (k < xs.length - 2 && v >= xs[k + 1]) k++; return k; };
  // what the face looked like before any cut, for "No cuts"
  if (old.mode === "split" && old.whole) t.whole = clone(old.whole);
  else if (old.mode !== "split") { t.whole = clone(old); delete t.whole.tag; delete t.whole.shade; }
  const oldPts = Object.fromEntries(before.cells.map((c) => [c.cell, c.pts]));
  for (const c of after.cells) {
    const mx = (after.xs[c.i] + after.xs[c.i + 1]) / 2, my = (after.ys[c.j] + after.ys[c.j + 1]) / 2;
    const oi = find(before.xs, mx), oj = find(before.ys, my);
    const key = `${oi},${oj}`;
    const src = clone((oldSplit.cells || {})[key] || { mode: "proj" });
    delete src.tag; delete src.shade;
    // the piece looks as that part of the old piece looked
    t.cells[c.cell] = oldPts[key] ? S.pieceTex(src, oldPts[key], face.n, c.pts) : src;
  }
  return t;
}

function setCuts(cs, ct) {
  const st = splitTarget();
  if (!st) return;
  const [p, b, face, whole] = st;
  snapshot();
  const clean = (xs) => [...new Set(xs.map((v) => Math.round(+v)).filter((v) => Number.isFinite(v) && v > 0))].sort((x, y) => x - y);
  cs = clean(cs); ct = clean(ct);
  if (!cs.length && !ct.length) {
    // no cuts: one texture again, the face's own from before it was cut
    const first = whole.mode === "split" ? whole.whole || (whole.cells || {})["0,0"] || { mode: "proj" } : whole;
    const t = clone(first);
    if (whole.tag) t.tag = whole.tag;
    if (whole.shade !== undefined) t.shade = whole.shade;
    writeBase(p, b, t);
    sel.face = b;
  } else {
    const t = recut(face, whole, [cs, ct]);
    writeBase(p, b, t);
    // the piece under the middle of what was picked stays picked
    const f = selFace();
    if (!f || !f.cell) sel.face = `${b}|0,0`;
  }
  sel.more = [];
  changed();
}

function cutHalf(axis) {
  const st = splitTarget();
  if (!st) return;
  const [, , face0, whole] = st;
  const face = L(face0);
  const info = S.splitCells(face.pts, face.n, whole.mode === "split" ? whole : { cuts: [[], []] });
  const cuts = whole.mode === "split" ? clone(whole.cuts || [[], []]) : [[], []];
  const f = selFace();
  // halve the piece picked (or the whole face)
  let i = 0, j = 0;
  if (f && f.cell) [i, j] = f.cell.split(",").map(Number);
  const xs = info.xs, ys = info.ys;
  if (axis === 0) cuts[0].push(Math.round((xs[i] + xs[i + 1]) / 2));
  else cuts[1].push(Math.round((ys[j] + ys[j + 1]) / 2));
  setCuts(cuts[0], cuts[1]);
}

function renderSplit(f) {
  const st = f ? splitTarget() : null;
  $("split-tools").hidden = !st;
  if (!st) return;
  const [, b, face0, whole] = st;
  const face = L(face0);
  const split = whole.mode === "split";
  const cuts = split ? whole.cuts || [[], []] : [[], []];
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  set("sp-s", (cuts[0] || []).join(", "));
  set("sp-t", (cuts[1] || []).join(", "));
  const info = S.splitCells(face.pts, face.n, split ? whole : { cuts: [[], []] });
  $("sp-size").textContent = `${Math.round(info.width)} × ${Math.round(info.height)} px`;
  $("sp-none").disabled = !split;
  const cells = $("cells");
  cells.innerHTML = "";
  if (!split) return;
  const grid = document.createElement("div");
  grid.className = "cellgrid";
  grid.style.gridTemplateColumns = `repeat(${info.cols}, 1fr)`;
  const byCell = Object.fromEntries(info.cells.map((c) => [c.cell, c]));
  for (let j = 0; j < info.rows; j++) {
    for (let i = 0; i < info.cols; i++) {
      const key = `${i},${j}`;
      const btn = document.createElement("button");
      const t = (whole.cells || {})[key] || { mode: "proj" };
      btn.textContent = { proj: "D", rect: "A", colour: "", uv: "O", none: "–" }[t.mode] ?? "?";
      if (t.mode === "colour") btn.style.background = t.rgb;
      btn.title = `piece ${i + 1}–${j + 1}`;
      btn.disabled = !byCell[key];
      const g = (whole.groups || []).find((x) => x.includes(key));
      if (f.cell === key || (f.group && f.group.includes(key))) btn.classList.add("on");
      if (g) { btn.classList.add("fused"); btn.title += " (fused)"; }
      btn.onclick = (e) => selectFace(sel.part, `${b}|${key}`, e.shiftKey);
      grid.appendChild(btn);
    }
  }
  cells.appendChild(grid);
}

// ── fusing faces that touch into one ───────────────────────────────────
// Pieces of one split face fuse into a group: one texture over the box round
// them, each piece its part of it (the generator draws the pieces). Faces of
// one generated part fuse into one face. The face picked first keeps its look
// and spreads it over the rest.
function fuse() {
  const picked = selFaces();
  if (picked.length < 2) return toast("Pick two or more faces that touch (Shift)");
  const pi = picked[0][0];
  if (picked.some(([q]) => q !== pi)) return toast("Faces of different parts cannot be fused");
  const p = cur.data.parts[pi];
  const bases = new Set(picked.map(([, k]) => splitKey(k)[0]));
  if (bases.size === 1 && picked.every(([, k]) => splitKey(k)[1])) return fuseCells(p, [...bases][0], picked);
  if (p.type === "mesh" && picked.every(([, k]) => !splitKey(k)[1])) return fuseMeshFaces(p, picked);
  toast("Only pieces of one cut face, or faces of one generated part, can be fused");
}

function fuseCells(p, b, picked) {
  const f = S.shapeFaces(p).find((x) => x.key === b);
  const whole = clone(baseTex(p, b));
  // every piece picked, with the groups they are in
  const cells = new Set();
  for (const [, k] of picked) {
    const c = splitKey(k)[1];
    const g = (whole.groups || []).find((x) => x.includes(c));
    (g || [c]).forEach((x) => cells.add(x));
  }
  // touching: one piece to the next across a side, all of them
  const list = [...cells];
  const seen = new Set([list[0]]), todo = [list[0]];
  while (todo.length) {
    const [i, j] = todo.pop().split(",").map(Number);
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const k = `${i + di},${j + dj}`;
      if (cells.has(k) && !seen.has(k)) { seen.add(k); todo.push(k); }
    }
  }
  if (seen.size !== cells.size) return toast("Those pieces do not touch: fuse pieces side by side");
  snapshot();
  const first = faceOf(p, picked[0][1]);
  const grp = list.sort((a, c) => { const [ai, aj] = a.split(",").map(Number), [ci, cj] = c.split(",").map(Number); return aj - cj || ai - ci; });
  whole.groups = (whole.groups || []).filter((g) => !g.some((x) => cells.has(x)));
  whole.groups.push(grp);
  whole.group_tex = whole.group_tex || {};
  for (const k of Object.keys(whole.group_tex)) if (!whole.groups.some((g) => g[0] === k)) delete whole.group_tex[k];
  const lf = L(f);
  const info = S.splitCells(lf.pts, lf.n, whole);
  const t = clone(first.tex);
  delete t.tag; delete t.shade;
  whole.group_tex[grp[0]] = S.pieceTex(t, L(first).pts, lf.n, groupBox(lf, info, grp));
  spreadGroup(f, whole, grp);
  writeBase(p, b, whole);
  sel = { part: sel.part, face: `${b}|${grp[0]}`, more: [] };
  changed();
  toast(`Fused ${cells.size} pieces into one`);
}

function unfuse() {
  const p = selPart(), f = selFace();
  if (!f || !f.group) return;
  snapshot();
  const whole = baseTex(p, f.base);
  whole.groups = (whole.groups || []).filter((g) => g !== f.group && g[0] !== f.group[0]);
  if (whole.group_tex) delete whole.group_tex[f.group[0]];
  if (!whole.groups.length) { delete whole.groups; delete whole.group_tex; }
  writeBase(p, f.base, whole);
  sel = { part: sel.part, face: `${f.base}|${f.group[0]}`, more: [] };
  changed();
}

function fuseMeshFaces(p, picked) {
  const idx = picked.map(([, k]) => +k);
  const faces = idx.map((i) => p.faces[i]);
  const n0 = S.polyNormal(faces[0].verts);
  const d0 = S.dot(faces[0].verts[0], n0);
  if (faces.some((f) => Math.abs(Math.abs(S.dot(S.polyNormal(f.verts), n0)) - 1) > 1e-6
      || f.verts.some((v) => Math.abs(S.dot(v, n0) - d0) > 1e-3))) {
    return toast("Those faces are not flat with each other: only faces in one plane fuse");
  }
  // their outline: the edges only one triangle has
  const key = (v) => v.map((c) => Math.round(c * 1000) / 1000).join(",");
  const at = {}, count = {};
  for (const f of faces) {
    for (const t of S.triangulate(f.verts, n0)) {
      for (let e = 0; e < 3; e++) {
        const a = f.verts[t[e]], b = f.verts[t[(e + 1) % 3]];
        at[key(a)] = a; at[key(b)] = b;
        const k = [key(a), key(b)].sort().join("|");
        count[k] = (count[k] || 0) + 1;
      }
    }
  }
  const nxt = {};
  for (const [k, c] of Object.entries(count)) {
    if (c !== 1) continue;
    const [a, b] = k.split("|");
    (nxt[a] = nxt[a] || []).push(b);
    (nxt[b] = nxt[b] || []).push(a);
  }
  const ends = Object.keys(nxt);
  if (!ends.length || ends.some((v) => nxt[v].length !== 2)) return toast("Those faces do not make one outline: fuse faces that share a side");
  const loop = [ends[0]];
  let prev = null, curK = ends[0];
  for (;;) {
    const [a, b] = nxt[curK];
    const n = a === prev ? b : a;
    if (n === ends[0]) break;
    loop.push(n); prev = curK; curK = n;
    if (loop.length > ends.length) break;
  }
  if (loop.length !== ends.length) return toast("Those faces do not make one outline: fuse faces that share a side");
  snapshot();
  const verts = loop.map((k) => at[k]);
  const tex = S.pieceTex(faces[0].tex || { mode: "proj" }, faces[0].verts, n0, verts);
  if ((faces[0].tex || {}).tag) tex.tag = faces[0].tex.tag;
  const keep = Math.min(...idx);
  p.faces[keep] = { verts, tex };
  p.faces = p.faces.filter((_, i) => i === keep || !idx.includes(i));
  sel = { part: sel.part, face: String(p.faces.indexOf(p.faces.find((x) => x.verts === verts))), more: [] };
  changed();
  toast(`Fused ${idx.length} faces into one`);
}

// Shift and the pointer passed over faces: each one it passes is picked too
let hoverPending = false;
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!e.shiftKey || e.buttons || !cur || knife.on || drag.on || hoverPending) return;
  hoverPending = true;
  requestAnimationFrame(() => {
    hoverPending = false;
    const h = pick(e);
    if (!h) return;
    const k = (faceOf(cur.data.parts[h.pi], h.key) || { key: h.key }).key;
    if (sel.face == null) { selectFace(h.pi, k); return; }
    if ((h.pi === sel.part && k === sel.face) || (sel.more || []).some(([a, b]) => a === h.pi && b === k)) return;
    sel.more = [...(sel.more || []), [h.pi, k]];
    rebuildHighlight();
    renderPanel();
  });
});

// ── extruding: a face pulled out into a new part ───────────────────────
// A face looking along an axis comes out as a box; any other as a prism (its
// outline moved along it). The new end shows what the face showed there; the
// side it stands on is hidden, flat against the face.
const BOX_SIDE = { "0,1": "east", "0,-1": "west", "1,1": "top", "1,-1": "bottom", "2,1": "front", "2,-1": "back" };
const OPPOSITE = { east: "west", west: "east", top: "bottom", bottom: "top", front: "back", back: "front" };

function capTexture(f, lf, depth, capPts) {
  // the texels the face showed, at the new end's corners (an outward move
  // changes where the drawing reads, the look must not)
  const tex = f.tex || { mode: "proj" };
  if (tex.mode === "colour" || tex.mode === "none") return clone(tex);
  if (tex.mode === "split") { const t = clone(tex); delete t.tag; delete t.shade; return t; }
  const back = capPts.map((q) => q.map((c, k) => c - lf.n[k] * depth));
  const t = S.pieceTex(tex.mode === "proj" ? { mode: "uv", uv: S.faceUVs(lf.pts, lf.n, { mode: "proj" }, {}) } : tex,
    lf.pts, lf.n, back);
  if (t.mode === "rect" && !t.repeat) {
    // an area: kept as an area, it moves with the end
    delete t.tag; delete t.shade;
    return t;
  }
  delete t.tag; delete t.shade;
  return t;
}

function extrudeFace(pi, key, depth, quiet = false) {
  const p = cur.data.parts[pi];
  const f = faceOf(p, key);
  if (!f) return null;
  const lf = L(f);
  const before = JSON.stringify(cur.data);
  const ax = [0, 1, 2].reduce((b, i) => (Math.abs(lf.n[i]) > Math.abs(lf.n[b]) ? i : b), 0);
  const sign = lf.n[ax] > 0 ? 1 : -1;
  let part, capKey;
  if (Math.abs(lf.n[ax]) > 0.999) {
    const lo = [0, 1, 2].map((k) => Math.min(...lf.pts.map((q) => q[k])));
    const hi = [0, 1, 2].map((k) => Math.max(...lf.pts.map((q) => q[k])));
    if (sign > 0) { lo[ax] = hi[ax]; hi[ax] += depth; } else { hi[ax] = lo[ax]; lo[ax] -= depth; }
    capKey = BOX_SIDE[`${ax},${sign}`];
    // a face that is not a rectangle of the axes comes out as a prism instead
    const rect = lf.pts.every((q) => [0, 1, 2].every((k) => k === ax || Math.abs(q[k] - lo[k]) < 1e-6 || Math.abs(q[k] - hi[k]) < 1e-6));
    if (rect && lf.pts.length === 4) {
      part = { type: "box", min: lo, max: hi, faces: {} };
      part.faces[capKey] = capTexture(f, lf, depth, S.corners(lo, hi, capKey));
      part.faces[OPPOSITE[capKey]] = { mode: "none" };
    }
  }
  if (!part) {
    capKey = "cap";
    const base = lf.pts.map((q) => q.slice());
    part = { type: "prism", base, dir: lf.n.slice(), depth, faces: { base: { mode: "none" } } };
    part.faces.cap = capTexture(f, lf, depth, base.map((q) => q.map((c, k) => c + lf.n[k] * depth)));
  }
  part.name = nextName("extruded");
  // turned with the part it came out of, about the same point
  if (p.quat) { part.quat = p.quat.slice(); part.pivot3 = S.rotator(p).pivot.slice(); } else {
    const t = S.turnOf(p);
    if (t) { part.turn = p.turn; part.pivot = [t[2], t[3]]; }
  }
  if (!quiet) snapshot();
  cur.data.parts.splice(pi + 1, 0, part);
  sel = { part: pi + 1, face: capKey, more: [] };
  return { pi: pi + 1, key: capKey, before };
}

function extrudePicked() {
  const picked = selFaces();
  if (!picked.length) return toast("Pick a face to extrude");
  snapshot();
  // from the last part first, so the indices of the others stay
  const made = [];
  for (const [pi, key] of picked.sort((a, b) => b[0] - a[0])) {
    const m = extrudeFace(pi, key, 4, true);
    if (m) made.push(m);
  }
  if (made.length) sel = { part: made[made.length - 1].pi, face: made[made.length - 1].key, more: [] };
  changed();
  toast(`Extruded ${made.length} face${made.length === 1 ? "" : "s"} 4 px: drag the new end to pull it further`);
}

// dragging the end of a part pulled out of a face: how far it comes out
function startDepthDrag(e, pi, key, before) {
  const part = cur.data.parts[pi];
  const r = S.rotator(part);
  let wdir;
  if (part.type === "prism") wdir = r.n(part.dir);
  else {
    const lf = S.localFaces(part).find((x) => x.key === key);
    wdir = r.n(lf.n);
  }
  const f = S.shapeFaces(part).find((x) => x.key === key);
  const c = f.pts.reduce((a, q) => a.map((v, k) => v + q[k] / f.pts.length), [0, 0, 0]);
  const a = screenOf(new THREE.Vector3(...c)), b = screenOf(new THREE.Vector3(...c.map((v, k) => v + wdir[k] * 10)));
  const dir = [b[0] - a[0], b[1] - a[1]];
  const lf = S.localFaces(part).find((x) => x.key === key);
  const ax = [0, 1, 2].reduce((m, i) => (Math.abs(lf.n[i]) > Math.abs(lf.n[m]) ? i : m), 0);
  selectFace(pi, key);
  Object.assign(drag, {
    on: true, moved: true, x: e.clientX, y: e.clientY, dir, len2: dir[0] * dir[0] + dir[1] * dir[1],
    ax, sign: lf.n[ax] >= 0 ? 1 : -1, move: false, depth: part.type === "prism",
    before, orig: clone(part), d: 0,
  });
  changed({ quiet: true });
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd, { once: true });
}

// the texture clipboard: a face's texture, for any number of other faces
let clipboard = null;
function copyTex() {
  const f = selFace();
  if (!f) return toast("Pick a face first");
  const t = clone(f.tex);
  delete t.tag;
  delete t.shade;
  if (t.mode === "uv") return toast("“Original” belongs to its own face: pick Drawing, Area or Colour to copy");
  clipboard = t;
  toast("Texture copied: pick faces (Shift+click for more) and Paste");
  renderPanel();
}
function pasteTex() {
  if (!clipboard) return toast("Copy a face's texture first");
  if (!selFaces().length) return toast("Pick the faces to paste on");
  setTex(clipboard);
  toast(`Pasted on ${selFaces().length} face${selFaces().length === 1 ? "" : "s"}`);
}
// every face of the model that looks the same way as the one picked
function selectSameSide() {
  const f = selFace();
  if (!f) return;
  const more = [];
  cur.data.parts.forEach((p, pi) => {
    for (const g of S.shapeFaces(p)) {
      if (S.dot(g.n, f.n) > 0.999 && !(pi === sel.part && g.key === sel.face)) more.push([pi, g.key]);
    }
  });
  sel.more = more;
  rebuildHighlight();
  renderPanel();
}

function nextName(base) {
  const names = new Set(cur.data.parts.map((p) => p.name));
  let k = 1;
  while (names.has(`${base} ${k}`)) k++;
  return `${base} ${k}`;
}

function addPart(type) {
  if (!cur) return;
  snapshot();
  const [w, h] = cur.info.cells;
  const p = selPart();
  let lo = [w * 8 - 8, 0, h * 8 - 8], hi = [w * 8 + 8, 16, h * 8 + 8];
  if (type === "gable" && p) {
    const [a, b] = S.bounds(p);
    lo = [a[0], b[1], a[2]]; hi = [b[0], b[1] + 12, b[2]];
  }
  const part = { type, name: nextName(type === "gable" ? "roof" : type), min: lo, max: hi, faces: {} };
  if (type === "wedge") part.rise = "n";
  if (type === "gable") part.ridge = "x";
  cur.data.parts.push(part);
  sel = { part: cur.data.parts.length - 1, face: null };
  changed();
}

function duplicatePart() {
  const p = selPart();
  if (!p) return;
  snapshot();
  const q = clone(p);
  q.name = nextName(p.name.replace(/ \d+$/, ""));
  if (q.type === "mesh") q.offset = [(q.offset || [0, 0, 0])[0] + 4, q.offset[1] || 0, q.offset[2] || 0];
  else { q.min[0] += 4; q.max[0] += 4; }
  cur.data.parts.splice(sel.part + 1, 0, q);
  sel = { part: sel.part + 1, face: null };
  changed();
}

function deletePart() {
  if (!selPart()) return;
  snapshot();
  cur.data.parts.splice(sel.part, 1);
  sel = { part: Math.min(sel.part, cur.data.parts.length - 1), face: null };
  changed();
}

// a part moved along a world axis: its own box (or a mesh's offset) and the
// point it turns about together, so a turned part moves straight
function shiftPart(p, o, ax, d) {
  if (p.type === "prism") {
    p.base = o.base.map((q) => { const r = q.slice(); r[ax] += d; return r; });
  } else if (p.type === "mesh") {
    p.offset = (o.offset || [0, 0, 0]).slice();
    p.offset[ax] += d;
  } else {
    p.min = o.min.slice(); p.max = o.max.slice();
    p.min[ax] += d; p.max[ax] += d;
  }
  if (o.pivot && ax !== 1) {
    p.pivot = o.pivot.slice();
    p.pivot[ax === 0 ? 0 : 1] += d;
  }
  if (o.pivot3) {
    p.pivot3 = o.pivot3.slice();
    p.pivot3[ax] += d;
  }
}

function nudge(ax, d) {
  const p = selPart();
  if (!p) return;
  snapshot();
  shiftPart(p, clone(p), ax, d);
  changed({ quiet: true });
}

// a quarter of a quarter turn at a time, about the part's middle as it is now
function turnPart(deg) {
  const p = selPart();
  if (!p) return;
  snapshot();
  if (p.quat) {
    // turned freely: 45° more about the vertical, on top of the rest
    const q = new THREE.Quaternion(...p.quat);
    q.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -deg * Math.PI / 180));
    setQuat(p, q);
    changed();
    return;
  }
  if (!p.pivot) {
    const [lo, hi] = S.localBounds(p);
    p.pivot = [(lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2];
  }
  const t = ((((p.turn || 0) + deg) % 360) + 360) % 360;
  if (t) p.turn = t; else delete p.turn;
  changed();
}

function meshToBox() {
  const p = selPart();
  if (!p || p.type !== "mesh") return;
  snapshot();
  const [lo, hi] = S.localBounds(p);
  const box = { type: "box", name: p.name, min: lo.map(Math.round), max: hi.map(Math.round), faces: {} };
  if (p.turn) { box.turn = p.turn; box.pivot = p.pivot; }
  cur.data.parts[sel.part] = box;
  sel.face = null;
  changed();
}

// ── panel ──────────────────────────────────────────────────────────────
const FACE_LABEL = {
  cap: "End", base: "Base",
  top: "Top", bottom: "Bottom", front: "Front (south)", back: "Back (north)", east: "East", west: "West",
  tall: "Tall side", slope: "Slope", side_a: "Side A", side_b: "Side B",
  slope_a: "Slope A", slope_b: "Slope B", end_a: "End A", end_b: "End B",
};

function renderPanel() {
  const parts = $("parts");
  parts.innerHTML = "";
  if (!cur) return;
  cur.data.parts.forEach((p, i) => {
    const d = document.createElement("div");
    d.className = "part" + (i === sel.part ? " on" : "");
    const n = p.type === "mesh" ? `${p.faces.length} faces` : p.type;
    d.innerHTML = `<span></span><span class="muted small">${n}</span>`;
    d.firstChild.textContent = p.name || `part ${i + 1}`;
    d.onclick = () => selectFace(i, null);
    parts.appendChild(d);
  });
  const p = selPart();
  $("part-props").hidden = !p;
  $("face-props").hidden = !p;
  $("art-section").hidden = !p;
  if (!p) return;
  renderPartFields();
  // faces
  const fs = S.shapeFaces(p);
  const chips = $("faces");
  chips.innerHTML = "";
  if (p.type !== "mesh" || fs.length <= 30) {
    fs.forEach((f) => {
      const b = document.createElement("button");
      b.textContent = faceLabel(f.key);
      if (f.key === splitKey(sel.face || "")[0]) b.className = "on";
      if (f.tex.mode === "none") b.style.opacity = 0.5;
      b.onclick = () => selectFace(sel.part, f.key);
      chips.appendChild(b);
    });
  } else {
    chips.innerHTML = `<span class="muted small">${fs.length} faces: click one in the view.</span>`;
  }
  const f = selFace();
  const nsel = selFaces().length;
  $("f-name").textContent = f ? faceLabel(f.key) + (nsel > 1 ? ` and ${nsel - 1} more` : "") : "— click one";
  renderSplit(f);
  $("f-paste").disabled = !clipboard || !f;
  $("f-fuse").disabled = nsel < 2;
  $("f-unfuse").hidden = !(f && f.group);
  $("f-copy").disabled = !f;
  $("f-same").disabled = !f;
  $("f-repeat").checked = !!(f && f.tex.repeat);
  const mode = f ? f.tex.mode || "proj" : null;
  document.querySelectorAll("#modes button").forEach((b) => {
    b.classList.toggle("on", b.dataset.m === mode);
    b.disabled = !f;
    if (b.dataset.m === "uv") b.hidden = !(mode === "uv" || (p._orig && p._orig[sel.face]));
  });
  $("f-all").disabled = !f;
  $("rect-tools").hidden = mode !== "rect";
  $("repeat-row").hidden = mode !== "rect";
  $("colour-tools").hidden = mode !== "colour";
  if (f && mode === "rect") $("f-rect").textContent = `x ${f.tex.rect[0]}–${f.tex.rect[2]}, y ${f.tex.rect[1]}–${f.tex.rect[3]}` + (f.tex.rot ? ` · turned ${f.tex.rot * 90}°` : "") + (f.tex.flip ? " · mirrored" : "");
  if (f && mode === "colour") $("f-colour").value = f.tex.rgb;
  $("f-shade").value = f && f.tex.shade !== undefined ? String(+f.tex.shade) : "";
  $("f-shade").disabled = !f;
  $("art-hint").textContent = !f ? "" : {
    proj: "the outline is what this face shows",
    rect: "drag over the art to choose the area",
    colour: "click a pixel to take its colour",
    uv: "as the generator laid it",
    none: "",
  }[mode] || "";
}

function renderPartFields() {
  const p = selPart();
  if (!p) return;
  if (document.activeElement !== $("p-name")) $("p-name").value = p.name || "";
  const mesh = p.type === "mesh";
  const prism = p.type === "prism";
  $("p-turn").textContent = p.quat ? "free" : `${p.turn || 0}°`;
  $("p-unturn").hidden = !(p.quat || p.turn);
  $("p-shape").hidden = mesh || prism;
  $("p-mesh").hidden = !mesh;
  $("p-prism").hidden = !prism;
  if (prism) { if (document.activeElement !== $("p-depth")) $("p-depth").value = p.depth; return; }
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  if (mesh) {
    const o = p.offset || [0, 0, 0];
    set("p-ox", o[0]); set("p-oy", o[1]); set("p-oz", o[2]);
  } else {
    set("p-x0", p.min[0]); set("p-y0", p.min[1]); set("p-z0", p.min[2]);
    set("p-w", p.max[0] - p.min[0]); set("p-h", p.max[1] - p.min[1]); set("p-d", p.max[2] - p.min[2]);
    $("p-rise-row").hidden = p.type !== "wedge";
    $("p-ridge-row").hidden = p.type !== "gable";
    if (p.type === "wedge") $("p-rise").value = p.rise || "n";
    if (p.type === "gable") $("p-ridge").value = p.ridge || "x";
  }
}

function bindField(id, fn) {
  $(id).addEventListener("change", () => {
    const p = selPart();
    if (!p) return;
    const v = $(id).type === "number" ? Math.round(+$(id).value) : $(id).value;
    if ($(id).type === "number" && !Number.isFinite(v)) return;
    snapshot();
    fn(p, v);
    changed({ quiet: true });
  });
}
bindField("p-name", (p, v) => { p.name = v.trim() || p.name; renderPanel(); });
bindField("p-x0", (p, v) => { const w = p.max[0] - p.min[0]; if (p.pivot) p.pivot[0] += v - p.min[0]; p.min[0] = v; p.max[0] = v + w; });
bindField("p-y0", (p, v) => { const w = p.max[1] - p.min[1]; p.min[1] = v; p.max[1] = v + w; });
bindField("p-z0", (p, v) => { const w = p.max[2] - p.min[2]; if (p.pivot) p.pivot[1] += v - p.min[2]; p.min[2] = v; p.max[2] = v + w; });
bindField("p-w", (p, v) => { p.max[0] = p.min[0] + Math.max(1, v); });
bindField("p-h", (p, v) => { p.max[1] = p.min[1] + Math.max(1, v); });
bindField("p-d", (p, v) => { p.max[2] = p.min[2] + Math.max(1, v); });
bindField("p-rise", (p, v) => { p.rise = v; });
bindField("p-ridge", (p, v) => { p.ridge = v; });
for (const [id, ax] of [["p-ox", 0], ["p-oy", 1], ["p-oz", 2]]) {
  bindField(id, (p, v) => {
    p.offset = p.offset || [0, 0, 0];
    if (p.pivot && ax !== 1) p.pivot[ax ? 1 : 0] += v - p.offset[ax];
    p.offset[ax] = v;
  });
}
$("p-tobox").onclick = meshToBox;
bindField("p-depth", (p, v) => { p.depth = Math.max(1, v); });
$("f-extrude").onclick = extrudePicked;
$("btn-extrude").onclick = extrudePicked;
$("p-turn-l").onclick = () => turnPart(-45);
$("p-unturn").onclick = () => {
  const p = selPart();
  if (!p) return;
  snapshot();
  delete p.quat; delete p.pivot3; delete p.turn; delete p.pivot;
  changed();
};
$("p-turn-r").onclick = () => turnPart(45);

document.querySelectorAll("#modes button").forEach((b) => {
  b.onclick = () => {
    const f = selFace();
    if (!f) return;
    const m = b.dataset.m;
    if (m === "proj") setTex({ mode: "proj" });
    else if (m === "none") setTex({ mode: "none" });
    else if (m === "colour") setTex({ mode: "colour", rgb: f.tex.rgb || guessColour(f) });
    else if (m === "rect") setTex({ mode: "rect", rect: f.tex.rect || defaultRect(f), rot: 0, flip: false });
    else if (m === "uv") {
      const o = selPart()._orig && selPart()._orig[sel.face];
      if (o) setTex(o);
    }
  };
});
$("f-all").onclick = () => {
  const f = selFace();
  if (!f) return;
  const t = clone(f.tex);
  delete t.tag;
  if (t.mode === "uv") return toast("“Original” belongs to one face: pick another kind to share it");
  setTex(t, true);
};
$("f-rotl").onclick = () => { const f = selFace(); if (f) setTex({ ...f.tex, rot: ((f.tex.rot || 0) + 3) % 4 }); };
$("f-rotr").onclick = () => { const f = selFace(); if (f) setTex({ ...f.tex, rot: ((f.tex.rot || 0) + 1) % 4 }); };
$("f-flip").onclick = () => { const f = selFace(); if (f) setTex({ ...f.tex, flip: !f.tex.flip }); };
$("f-repeat").onchange = () => {
  const f = selFace();
  if (!f || f.tex.mode !== "rect") return;
  const t = { ...f.tex };
  if ($("f-repeat").checked) t.repeat = true; else delete t.repeat;
  setTex(t);
};
$("f-copy").onclick = copyTex;
$("f-arrows").onclick = () => {
  areaKeys = !areaKeys;
  $("f-arrows").classList.toggle("on", areaKeys);
  $("f-arrows").textContent = areaKeys ? "Arrow keys move the area: on" : "Arrow keys move the area: off";
  toast(areaKeys ? "Arrow keys now move the face's area a pixel (Shift: 4); the part stays" : "Arrow keys move the part again");
};
$("f-fuse").onclick = fuse;
$("f-unfuse").onclick = unfuse;
$("sp-v").onclick = () => cutHalf(0);
$("sp-h").onclick = () => cutHalf(1);
$("sp-none").onclick = () => setCuts([], []);
for (const id of ["sp-s", "sp-t"]) {
  $(id).addEventListener("change", () => setCuts($("sp-s").value.split(/[ ,]+/), $("sp-t").value.split(/[ ,]+/)));
}
$("f-paste").onclick = pasteTex;
$("f-same").onclick = selectSameSide;
$("f-colour").addEventListener("change", () => setTex({ mode: "colour", rgb: $("f-colour").value }));
$("f-shade").addEventListener("change", () => {
  const f = selFace();
  if (!f) return;
  const t = clone(f.tex);
  if ($("f-shade").value === "") delete t.shade; else t.shade = +$("f-shade").value;
  setTex(t);
});

function faceUVsOf(f) {
  const l = L(f);
  try { return S.faceUVs(l.pts, l.n, f.tex.mode === "colour" ? { mode: "proj" } : f.tex, {}); } catch (e) { return null; }
}
function defaultRect(f) {
  const l = L(f);
  const uv = S.faceUVs(l.pts, l.n, { mode: "proj" }, {});
  const W = cur.img.width, H = cur.img.height;
  const us = uv.map((t) => t[0]), vs = uv.map((t) => t[1]);
  const c = (v, m) => Math.max(0, Math.min(m, Math.round(v)));
  let r = [c(Math.min(...us), W), c(Math.min(...vs), H), c(Math.max(...us), W), c(Math.max(...vs), H)];
  if (r[2] - r[0] < 1) r[2] = Math.min(W, r[0] + 1);
  if (r[3] - r[1] < 1) r[3] = Math.min(H, r[1] + 1);
  return r;
}
function guessColour(f) {
  const l = L(f);
  const uv = S.faceUVs(l.pts, l.n, f.tex.mode === "rect" || f.tex.mode === "uv" ? f.tex : { mode: "proj" }, {});
  const u = uv.reduce((s, t) => s + t[0], 0) / uv.length, v = uv.reduce((s, t) => s + t[1], 0) / uv.length;
  const g = cur.canvas.getContext("2d");
  const x = Math.max(0, Math.min(cur.img.width - 1, Math.floor(u))), y = Math.max(0, Math.min(cur.img.height - 1, Math.floor(v)));
  const d = g.getImageData(x, y, 1, 1).data;
  if (d[3] < 128) return "#808080";
  return "#" + [d[0], d[1], d[2]].map((c) => c.toString(16).padStart(2, "0")).join("");
}

// ── the art: where a face's texture comes from ─────────────────────────
let artZoom = 3;
const artCv = $("art");
function drawArt() {
  if (!cur) return;
  const c = cur.canvas, z = artZoom;
  artCv.width = c.width * z;
  artCv.height = c.height * z;
  const g = artCv.getContext("2d");
  g.imageSmoothingEnabled = false;
  g.clearRect(0, 0, artCv.width, artCv.height);
  g.drawImage(c, 0, 0, c.width * z, c.height * z);
  // the drawing's own rows, the rest the generator's extra bands
  const dh = cur.info.cells[1] * 16;
  g.strokeStyle = "rgba(255,255,255,.35)";
  g.setLineDash([4, 4]);
  g.strokeRect(0.5, 0.5, cur.info.cells[0] * 16 * z - 1, dh * z - 1);
  g.setLineDash([]);
  g.fillStyle = "rgba(255,255,255,.55)";
  g.font = "11px system-ui";
  g.fillText("drawing", 3, 12);
  if (c.height > dh + 4) g.fillText("extra", 3, dh * z + 12);
  const f = selFace();
  if (f && f.tex.mode === "rect" && f.tex.repeat) {
    const [x0, y0, x1, y1] = f.tex.rect;
    g.fillStyle = "rgba(255,210,74,.18)";
    g.fillRect(x0 * z, y0 * z, (x1 - x0) * z, (y1 - y0) * z);
    g.strokeStyle = "#ffd24a";
    g.lineWidth = 2;
    g.strokeRect(x0 * z, y0 * z, (x1 - x0) * z, (y1 - y0) * z);
    g.lineWidth = 1;
  } else if (f && f.tex.mode !== "none" && f.tex.mode !== "colour") {
    const uv = faceUVsOf(f);
    if (uv) {
      g.beginPath();
      uv.forEach((t, i) => (i ? g.lineTo(t[0] * z, t[1] * z) : g.moveTo(t[0] * z, t[1] * z)));
      g.closePath();
      g.fillStyle = "rgba(255,210,74,.18)";
      g.fill();
      g.strokeStyle = "#ffd24a";
      g.lineWidth = 2;
      g.stroke();
      g.lineWidth = 1;
    }
  }
  if (artDrag.on) {
    const [x0, y0, x1, y1] = artDrag.rect;
    g.strokeStyle = "#ff7a45";
    g.lineWidth = 2;
    g.strokeRect(x0 * z, y0 * z, (x1 - x0) * z, (y1 - y0) * z);
    g.lineWidth = 1;
  }
}
const artDrag = { on: false };
function artPx(e) {
  const r = artCv.getBoundingClientRect();
  return [Math.floor((e.clientX - r.left) / artZoom), Math.floor((e.clientY - r.top) / artZoom)];
}
artCv.addEventListener("pointerdown", (e) => {
  const f = selFace();
  if (!f || !cur) return;
  const [x, y] = artPx(e);
  if (f.tex.mode === "colour") {
    const d = cur.canvas.getContext("2d").getImageData(x, y, 1, 1).data;
    if (d[3] < 128) return toast("That pixel is clear");
    setTex({ mode: "colour", rgb: "#" + [d[0], d[1], d[2]].map((c) => c.toString(16).padStart(2, "0")).join("") });
    return;
  }
  Object.assign(artDrag, { on: true, sx: x, sy: y, rect: [x, y, x + 1, y + 1] });
  artCv.setPointerCapture(e.pointerId);
  drawArt();
});
artCv.addEventListener("pointermove", (e) => {
  if (!cur) return;
  const [x, y] = artPx(e);
  const d = cur.canvas.getContext("2d").getImageData(Math.max(0, x), Math.max(0, y), 1, 1).data;
  $("art-pos").textContent = `${x}, ${y}` + (d[3] >= 128 ? `  #${[d[0], d[1], d[2]].map((c) => c.toString(16).padStart(2, "0")).join("")}` : "  clear");
  if (!artDrag.on) return;
  const W = cur.canvas.width, H = cur.canvas.height;
  const cx = Math.max(0, Math.min(W - 1, x)), cy = Math.max(0, Math.min(H - 1, y));
  artDrag.rect = [Math.min(artDrag.sx, cx), Math.min(artDrag.sy, cy), Math.max(artDrag.sx, cx) + 1, Math.max(artDrag.sy, cy) + 1];
  drawArt();
});
artCv.addEventListener("pointerup", () => {
  if (!artDrag.on) return;
  artDrag.on = false;
  const f = selFace();
  if (!f) return;
  const keep = f.tex.mode === "rect" ? { rot: f.tex.rot || 0, flip: !!f.tex.flip, ...(f.tex.repeat ? { repeat: true } : {}) } : { rot: 0, flip: false };
  setTex({ mode: "rect", rect: artDrag.rect, ...keep });
});
$("art-zoom-in").onclick = () => { artZoom = Math.min(10, artZoom + 1); drawArt(); };
$("art-zoom-out").onclick = () => { artZoom = Math.max(1, artZoom - 1); drawArt(); };

// ── the game's view: the model where it stands, by the console's camera ─
const gv = $("gameview");
const grend = new THREE.WebGLRenderer({ antialias: false });
grend.outputColorSpace = THREE.LinearSRGBColorSpace;
grend.setPixelRatio(1);
grend.setSize(480, 288);
gv.appendChild(grend.domElement);
const gscene = new THREE.Scene();
gscene.background = new THREE.Color(0x000000);
const gcam = new THREE.PerspectiveCamera(35, 400 / 240, 0.05, 300);
const game = { pitch: 40, dist: 9, yaw: 0, pan: [0, 0], scene: null, selfGroups: [], others: new THREE.Group(), ground: null };
gscene.add(game.others);

function renderGame() {
  if (!cur || !game.scene) return;
  const [w, h] = cur.info.cells;
  const here = game.scene.here;
  const t = new THREE.Vector3(here[0] + w / 2 + game.pan[0], 0, here[1] + h / 2 + game.pan[1]);
  const p = THREE.MathUtils.degToRad(game.pitch), y = THREE.MathUtils.degToRad(game.yaw);
  gcam.position.set(t.x + Math.sin(y) * game.dist, Math.tan(p) * game.dist, t.z + Math.cos(y) * game.dist);
  gcam.lookAt(t);
  grend.render(gscene, gcam);
}

async function loadScene() {
  game.others.clear();
  for (const g of game.selfGroups) gscene.remove(g);
  game.selfGroups = [];
  if (game.ground) { gscene.remove(game.ground); game.ground = null; }
  game.scene = null;
  groundMesh = null;
  if (!cur) return;
  const name = cur.name;
  let sc;
  try { sc = await backend.scene(name); } catch (e) { $("g-note").textContent = e.message; return; }
  if (!cur || cur.name !== name) return;
  game.scene = sc;
  const gimg = await loadImage(sc.ground);
  const gtex = makeTexture(gimg);
  const gw = sc.x1 - sc.x0, gh = sc.y1 - sc.y0;
  const pg = new THREE.PlaneGeometry(gw, gh);
  pg.rotateX(-Math.PI / 2);
  game.ground = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ map: gtex }));
  gtex.flipY = true;
  gtex.needsUpdate = true;
  game.ground.position.set(sc.x0 + gw / 2, 0, sc.y0 + gh / 2);
  gscene.add(game.ground);
  // the same ground under the editor's model, in its pixels
  const eg = new THREE.PlaneGeometry(gw * 16, gh * 16);
  eg.rotateX(-Math.PI / 2);
  groundMesh = new THREE.Mesh(eg, new THREE.MeshBasicMaterial({ map: gtex, transparent: true, opacity: 0.55, depthWrite: false }));
  groundMesh.position.set((sc.x0 - sc.here[0]) * 16 + gw * 8, -0.2, (sc.y0 - sc.here[1]) * 16 + gh * 8);
  rebuildHelpers();
  rebuildGameSelf();
  const others = sc.models.filter((m) => m.name !== name);
  $("g-note").textContent = `${pretty(sc.layout)} · ${sc.models.length} model(s) here` + (sc.complete ? "" : " (still finding the others…)") + " · drag to look round";
  for (const m of others) {
    try {
      const c = await otherModel(m.name);
      if (!cur || cur.name !== name) return;
      const mesh = new THREE.Mesh(c.geom, c.mat);
      mesh.scale.setScalar(1 / 16);
      mesh.position.set(m.px, 0, m.py);
      game.others.add(mesh);
    } catch (e) { /* skip it */ }
  }
}

async function otherModel(name) {
  if (cache[name]) return cache[name];
  const info = await backend.model(name);
  const img = await loadImage(await backend.artURL(name));
  const canvas = makeCanvas(img, info.data);
  const tex = makeTexture(canvas);
  const { geom } = makeGeometry(info.data, img.width, img.height);
  cache[name] = { geom, mat: makeMaterial(tex) };
  return cache[name];
}

function rebuildGameSelf() {
  for (const g of game.selfGroups) { gscene.remove(g); }
  game.selfGroups = [];
  if (!cur || !game.scene || !editMesh) return;
  for (const m of game.scene.models.filter((x) => x.name === cur.name)) {
    const mesh = new THREE.Mesh(editMesh.geometry, cur.mat);
    mesh.scale.setScalar(1 / 16);
    mesh.position.set(m.px, 0, m.py);
    gscene.add(mesh);
    game.selfGroups.push(mesh);
  }
  if (!game.selfGroups.length) {
    const mesh = new THREE.Mesh(editMesh.geometry, cur.mat);
    mesh.scale.setScalar(1 / 16);
    mesh.position.set(game.scene.here[0], 0, game.scene.here[1]);
    gscene.add(mesh);
    game.selfGroups.push(mesh);
  }
}

$("g-pitch").oninput = () => { game.pitch = +$("g-pitch").value; };
$("g-zoom").oninput = () => { game.dist = +$("g-zoom").value; };
$("g-left").onclick = () => { game.yaw -= 15; };
$("g-right").onclick = () => { game.yaw += 15; };
$("g-reset").onclick = () => {
  Object.assign(game, { pitch: 40, dist: 9, yaw: 0, pan: [0, 0] });
  $("g-pitch").value = 40; $("g-zoom").value = 9;
};
gv.addEventListener("pointerdown", (e) => {
  const sx = e.clientX, sy = e.clientY, p0 = game.pan.slice();
  gv.setPointerCapture(e.pointerId);
  const mv = (ev) => {
    const k = game.dist / 160, y = THREE.MathUtils.degToRad(game.yaw);
    const dx = -(ev.clientX - sx) * k, dz = -(ev.clientY - sy) * k;
    game.pan = [p0[0] + dx * Math.cos(y) + dz * Math.sin(y), p0[1] - dx * Math.sin(y) + dz * Math.cos(y)];
  };
  gv.addEventListener("pointermove", mv);
  gv.addEventListener("pointerup", () => gv.removeEventListener("pointermove", mv), { once: true });
});
gv.addEventListener("wheel", (e) => {
  e.preventDefault();
  game.dist = Math.max(4, Math.min(20, game.dist * (e.deltaY > 0 ? 1.1 : 0.9)));
  $("g-zoom").value = game.dist;
}, { passive: false });

// ── the GBA's view: the 2D check, live ─────────────────────────────────
const M = 8;
const brend = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
brend.outputColorSpace = THREE.LinearSRGBColorSpace;
brend.setPixelRatio(1);
const bscene = new THREE.Scene();
const bcam = new THREE.Camera();
bcam.matrixAutoUpdate = false;
let btarget = null;

function renderGba() {
  if (!cur || !editMesh) return;
  const [cw, ch] = cur.info.cells;
  const W = cw * 16, H = ch * 16;
  const Wc = W + 2 * M, Hc = H + M;
  const K = 4096;
  bcam.projectionMatrix.set(
    2 / Wc, 0, 0, -1 + 2 * M / Wc,
    0, 2 / Hc, -2 / Hc, 1 - 2 * M / Hc,
    0, -1 / K, -1 / K, 0,
    0, 0, 0, 1);
  bcam.projectionMatrixInverse.copy(bcam.projectionMatrix).invert();
  if (!btarget || btarget.width !== Wc || btarget.height !== Hc) {
    if (btarget) btarget.dispose();
    btarget = new THREE.WebGLRenderTarget(Wc, Hc, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  }
  bscene.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  bscene.clear();
  bscene.add(new THREE.Mesh(makeGeometry(cur.data, cur.img.width, cur.img.height, true).geom, cur.mat));
  brend.setRenderTarget(btarget);
  brend.setClearColor(0x000000, 0);
  brend.clear();
  brend.render(bscene, bcam);
  const buf = new Uint8Array(Wc * Hc * 4);
  brend.readRenderTargetPixels(btarget, 0, 0, Wc, Hc, buf);
  brend.setRenderTarget(null);
  // rows bottom-up from the GPU
  const got = new ImageData(Wc, Hc);
  for (let y = 0; y < Hc; y++) got.data.set(buf.subarray((Hc - 1 - y) * Wc * 4, (Hc - y) * Wc * 4), y * Wc * 4);
  const room = Math.max(120, ($("gba").clientWidth - 30) / 3);
  const z = Math.max(1, Math.min(5, Math.floor(room / Wc)));
  const draw = document.createElement("canvas");
  draw.width = Wc; draw.height = Hc;
  const dg = draw.getContext("2d");
  dg.drawImage(cur.img, 0, 0, W, H, M, M, W, H);
  const want = dg.getImageData(0, 0, Wc, Hc);
  const diff = new ImageData(Wc, Hc);
  let wrong = 0, missing = 0, extra = 0;
  for (let y = 0; y < Hc; y++) for (let x = 0; x < Wc; x++) {
    const i = (y * Wc + x) * 4;
    const inArt = x >= M && x < M + W && y >= M && y < M + H;
    const a = inArt && want.data[i + 3] >= 128, g = got.data[i + 3] >= 128;
    let c;
    if (a && !g) { missing++; c = [255, 0, 255]; }
    else if (a && g && (got.data[i] !== want.data[i] || got.data[i + 1] !== want.data[i + 1] || got.data[i + 2] !== want.data[i + 2])) { wrong++; c = [255, 40, 40]; }
    else if (!a && g && inArt) { extra++; c = [0, 230, 230]; }
    else if (a) c = [want.data[i] / 3, want.data[i + 1] / 3, want.data[i + 2] / 3];
    else c = null;
    if (c) { diff.data[i] = c[0]; diff.data[i + 1] = c[1]; diff.data[i + 2] = c[2]; diff.data[i + 3] = 255; }
  }
  const put = (id, img) => {
    const cv = $(id);
    cv.width = Wc; cv.height = Hc;
    cv.style.width = Wc * z + "px"; cv.style.height = Hc * z + "px";
    cv.getContext("2d").putImageData(img, 0, 0);
  };
  put("gba-draw", want);
  put("gba-model", got);
  put("gba-diff", diff);
  const total = wrong + missing + extra;
  $("gba-diff-cap").innerHTML = total === 0 ? '<span style="color:var(--ok)">Matches the drawing</span>'
    : `<span style="color:#ff6b6b">${wrong} wrong</span> · <span style="color:#ff5cff">${missing} missing</span> · <span style="color:#3fe0e0">${extra} extra</span>`;
}

$("btn-check").onclick = async () => {
  if (!cur) return;
  $("check-result").textContent = "Checking…";
  try {
    const r = await backend.check(cur.name, strip(cur.data));
    const ok = r.wrong + r.missing + r.extra <= r.tolerance;
    $("check-result").innerHTML = `<b style="color:${ok ? "var(--ok)" : "var(--bad)"}">${ok ? "Passes" : "Differs"}</b> the build's check: ${r.wrong} wrong, ${r.missing} missing, ${r.extra} extra` +
      (r.tolerance ? ` (allowed ${r.tolerance})` : "") + ` <span class="muted">· drawing | model | differences</span><br><img src="${r.image}">`;
  } catch (e) { $("check-result").textContent = e.message; }
};

// ── models: list, open, save ───────────────────────────────────────────
function renderList() {
  const q = $("search").value.trim().toLowerCase();
  const el = $("list");
  el.innerHTML = "";
  const shown = models.filter((m) => {
    if (filter === "outdoor" && m.interior) return false;
    if (filter === "interior" && !m.interior) return false;
    if (filter === "edited" && !m.edited) return false;
    return !q || m.name.includes(q) || pretty(m.layout).toLowerCase().includes(q);
  });
  const groups = {};
  for (const m of shown) (groups[m.layout] = groups[m.layout] || []).push(m);
  for (const lid of Object.keys(groups).sort((a, b) => pretty(a).localeCompare(pretty(b)))) {
    const h = document.createElement("div");
    h.className = "group";
    h.textContent = pretty(lid);
    el.appendChild(h);
    for (const m of groups[lid].sort((a, b) => a.name.localeCompare(b.name))) {
      const d = document.createElement("div");
      d.className = "item" + (cur && cur.name === m.name ? " on" : "");
      d.innerHTML = `<span></span><span>${m.new ? '<span class="tag new">new</span>' : m.edited ? '<span class="tag ed">edited</span>' : ""}</span>`;
      d.firstChild.textContent = m.name;
      d.title = `${m.name} · ${m.cells[0]}×${m.cells[1]} cells · ${pretty(m.layout)}`;
      d.onclick = () => openModel(m.name);
      el.appendChild(d);
    }
  }
  if (!shown.length) el.innerHTML = '<div class="muted pad">Nothing matches.</div>';
}
$("search").addEventListener("input", renderList);
document.querySelectorAll("#filters button").forEach((b) => {
  b.onclick = () => {
    filter = b.dataset.f;
    document.querySelectorAll("#filters button").forEach((x) => x.classList.toggle("on", x === b));
    renderList();
  };
});

async function refreshList() {
  models = await backend.models();
  renderList();
}

function updateTitle() {
  if (!cur) {
    $("model-name").textContent = "No model open";
    $("badges").innerHTML = "";
    return;
  }
  $("model-name").textContent = cur.name + (cur.dirty ? " •" : "");
  $("model-name").classList.remove("muted");
  const i = cur.info;
  const b = [`<span class="tag">${pretty(i.layout)}</span>`, `<span class="tag">${i.cells[0]}×${i.cells[1]} cells</span>`];
  if (i.places != null) {
    // a new model stands wherever the maps draw its cells the same: a cell
    // of plain grass is drawn the same all over
    const many = i.new && i.places > 8;
    b.push(`<span class="tag${many ? " stale" : ""}" title="${many ? "Its cells are drawn the same in many places: pick cells only this object has" : "Where the maps draw it the same"}">stands in ${i.places} place${i.places === 1 ? "" : "s"}</span>`);
  }
  if (i.new) b.push('<span class="tag new">new</span>');
  else if (i.edited) b.push('<span class="tag ed">edited</span>');
  else b.push('<span class="tag">as generated</span>');
  if (i.stale) b.push('<span class="tag stale" title="The art changed since this was edited: areas picked from it may have moved">art changed</span>');
  $("badges").innerHTML = b.join("");
  $("btn-undo").disabled = !undoStack.length;
  $("btn-redo").disabled = !redoStack.length;
}

async function openModel(name) {
  if (cur && cur.dirty && !confirm(`${cur.name} has unsaved changes. Leave it?`)) return;
  groundMesh = null;
  try {
    const info = await backend.model(name);
    const img = await loadImage(await backend.artURL(name));
    const canvas = makeCanvas(img, info.data);
    const tex = makeTexture(canvas);
    cur = { name, info, data: clone(info.data), img, canvas, tex, mat: makeMaterial(tex), dirty: false, cols: S.colourList(info.data).join(",") };
    undoStack = []; redoStack = [];
    sel = { part: cur.data.parts.length ? 0 : -1, face: null };
    artZoom = Math.max(1, Math.min(6, Math.floor(300 / img.width)));
    rebuildHelpers();
    rebuildEditMesh();
    setView("free");
    renderPanel();
    drawArt();
    renderGba();
    $("check-result").textContent = "";
    updateTitle();
    renderList();
    history.replaceState(null, "", "#" + name);
    loadScene();
  } catch (e) {
    toast("Could not open " + name + ": " + e.message, 4000);
  }
}

function strip(data) {
  return JSON.parse(JSON.stringify(data, (k, v) => (k.startsWith("_") ? undefined : v)));
}

async function save() {
  if (!cur) return;
  try {
    const saved = await backend.save(cur.name, strip(cur.data));
    cur.dirty = false;
    cur.info.edited = true;
    cur.info.stale = false;
    const keep = cur.data.parts.map((p) => p._orig);
    cur.data = saved;
    cur.data.parts.forEach((p, i) => { if (keep[i]) p._orig = keep[i]; });
    delete cache[cur.name];
    toast(backend.savedNote || "Saved: the generator builds it like this now");
    updateTitle();
    await refreshList();
  } catch (e) {
    toast("Not saved: " + e.message, 5000);
  }
}

async function revert() {
  if (!cur) return;
  const what = cur.info.new ? "delete this new model" : "throw away the edits and go back to the generated model";
  if (!confirm(`Really ${what}?`)) return;
  try {
    const r = await backend.revert(cur.name);
    const name = cur.name;
    cur.dirty = false;
    delete cache[name];
    await refreshList();
    if (r.deleted) {
      cur = null;
      modelGroup.clear(); editMesh = null; helpers.clear();
      renderPanel(); updateTitle();
    } else openModel(name);
  } catch (e) { toast(e.message, 4000); }
}

$("btn-save").onclick = save;
$("btn-revert").onclick = revert;
$("btn-undo").onclick = undo;
$("btn-redo").onclick = redo;
$("add-box").onclick = () => addPart("box");
$("add-wedge").onclick = () => addPart("wedge");
$("add-gable").onclick = () => addPart("gable");
$("btn-dup").onclick = duplicatePart;
$("btn-del").onclick = deletePart;
$("btn-knife").onclick = () => setKnife(!knife.on);
$("btn-rotate").onclick = () => setRotate(!rot.on);
for (const k of ["front", "side", "top", "free"]) $("view-" + k).onclick = () => setView(k);

window.addEventListener("keydown", (e) => {
  const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName);
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); save(); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); duplicatePart(); return; }
  if (mod && e.key.toLowerCase() === "c") { e.preventDefault(); copyTex(); return; }
  if (mod && e.key.toLowerCase() === "v") { e.preventDefault(); pasteTex(); return; }
  if (e.key === "Escape" && sel.more && sel.more.length) { sel.more = []; rebuildHighlight(); renderPanel(); return; }
  if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deletePart(); return; }
  const step = e.shiftKey ? 4 : 1;
  const map = { ArrowLeft: [0, -step], ArrowRight: [0, step], ArrowUp: [2, -step], ArrowDown: [2, step], PageUp: [1, step], PageDown: [1, -step] };
  if (areaKeys && selFace() && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
    e.preventDefault();
    const m = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    moveArea(...m);
    return;
  }
  if (map[e.key] && selPart()) { e.preventDefault(); nudge(...map[e.key]); }
  if (e.key === "f") setView("free");
  if (e.key === "k" || e.key === "K") setKnife(!knife.on);
  if (e.key === "r" || e.key === "R") setRotate(!rot.on);
  if (e.key === "Escape" && knife.on) setKnife(false);
});
window.addEventListener("beforeunload", (e) => { if (cur && cur.dirty) { e.preventDefault(); e.returnValue = ""; } });

// ── new model ──────────────────────────────────────────────────────────
const nd = $("new-dialog");
const nm = { img: null, rect: null, z: 2 };
$("btn-new").onclick = async () => {
  $("new-error").textContent = "";
  if (!$("layout-list").children.length) {
    const ids = await backend.layouts();
    $("layout-list").innerHTML = ids.map((i) => `<option value="${i}">${pretty(i)}</option>`).join("");
  }
  if (cur && !$("new-layout").value) $("new-layout").value = cur.info.layout;
  nd.showModal();
  if ($("new-layout").value) loadNewMap();
};
async function loadNewMap() {
  const lid = $("new-layout").value.trim();
  if (!lid) return;
  try {
    nm.img = await loadImage(await backend.layoutURL(lid));
    nm.rect = null;
    nm.z = nm.img.width > 900 ? 1 : 2;
    drawNewMap();
    $("new-rect").textContent = "drag over the cells it stands on";
  } catch (e) { $("new-error").textContent = "No such map"; }
}
$("new-load").onclick = loadNewMap;
$("new-layout").addEventListener("change", loadNewMap);
function drawNewMap() {
  const c = $("new-map"), z = nm.z;
  if (!nm.img) return;
  c.width = nm.img.width * z; c.height = nm.img.height * z;
  const g = c.getContext("2d");
  g.imageSmoothingEnabled = false;
  g.drawImage(nm.img, 0, 0, c.width, c.height);
  g.strokeStyle = "rgba(255,255,255,.12)";
  for (let x = 0; x <= nm.img.width; x += 16) { g.beginPath(); g.moveTo(x * z + 0.5, 0); g.lineTo(x * z + 0.5, c.height); g.stroke(); }
  for (let y = 0; y <= nm.img.height; y += 16) { g.beginPath(); g.moveTo(0, y * z + 0.5); g.lineTo(c.width, y * z + 0.5); g.stroke(); }
  if (nm.rect) {
    const [x, y, w, h] = nm.rect;
    g.fillStyle = "rgba(255,122,69,.25)";
    g.fillRect(x * 16 * z, y * 16 * z, w * 16 * z, h * 16 * z);
    g.strokeStyle = "#ff7a45"; g.lineWidth = 2;
    g.strokeRect(x * 16 * z, y * 16 * z, w * 16 * z, h * 16 * z);
    g.lineWidth = 1;
  }
}
$("new-map").addEventListener("pointerdown", (e) => {
  const c = $("new-map");
  const cell = (ev) => {
    const r = c.getBoundingClientRect();
    return [Math.floor((ev.clientX - r.left) / (16 * nm.z)), Math.floor((ev.clientY - r.top) / (16 * nm.z))];
  };
  const [sx, sy] = cell(e);
  c.setPointerCapture(e.pointerId);
  const mv = (ev) => {
    const [x, y] = cell(ev);
    nm.rect = [Math.min(sx, x), Math.min(sy, y), Math.abs(x - sx) + 1, Math.abs(y - sy) + 1];
    $("new-rect").textContent = `${nm.rect[2]}×${nm.rect[3]} cells at ${nm.rect[0]}, ${nm.rect[1]}`;
    drawNewMap();
  };
  mv(e);
  c.addEventListener("pointermove", mv);
  c.addEventListener("pointerup", () => c.removeEventListener("pointermove", mv), { once: true });
});
$("new-create").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!nm.rect) { $("new-error").textContent = "Drag over the cells first"; return; }
  const name = $("new-name").value.trim();
  try {
    await backend.create(name, $("new-layout").value.trim(), nm.rect);
    nd.close();
    await refreshList();
    await openModel(name);
    cur.dirty = true;
    updateTitle();
    toast("A box to start from: drag its faces, add parts, then Save");
  } catch (err) { $("new-error").textContent = err.message; }
});

// ── start ──────────────────────────────────────────────────────────────
async function start() {
  try {
    await backend.start((msg) => { $("loading-text").textContent = msg; });
  } catch (e) {
    $("loading-text").textContent = "Failed: " + e.message;
    return;
  }
  $("loading").hidden = true;
  await refreshList();
  const want = decodeURIComponent(location.hash.slice(1));
  if (want && models.some((m) => m.name === want)) openModel(want);
  // the placements come later: the list's counts and the game view fill in
  const poll = setInterval(async () => {
    const st = await backend.status().catch(() => null);
    if (st && st.placed) {
      clearInterval(poll);
      if (cur) {
        const info = await backend.model(cur.name).catch(() => null);
        if (info && cur) { cur.info.places = info.places; cur.info.placement = info.placement; updateTitle(); }
        loadScene();
      }
    }
  }, 3000);
}
updateTitle();
start();
