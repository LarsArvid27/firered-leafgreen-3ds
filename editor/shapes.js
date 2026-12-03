// The editor's geometry: the same as scripts/voxel_edit.py, which the
// generator builds the game's models with. Change both together.
//
// Coordinates are the model's pixels: x east, y up, z south.

export const SIDES = ["top", "bottom", "front", "back", "east", "west"];
export const SIDE_NORMAL = {
  top: [0, 1, 0], bottom: [0, -1, 0], front: [0, 0, 1],
  back: [0, 0, -1], east: [1, 0, 0], west: [-1, 0, 0],
};
export const SHADE = { art: 1.0, west: 0.80, east: 0.72, back: 0.66 };

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => {
  const n = Math.sqrt(dot(a, a));
  return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
};
export { dot, sub, cross, norm };

export function polyNormal(pts) {
  const n = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return norm(n);
}

export function frame(n) {
  let up;
  if (Math.abs(n[1]) > 0.999) up = n[1] > 0 ? [0, 0, -1] : [0, 0, 1];
  else up = norm(sub([0, 1, 0], [n[0] * n[1], n[1] * n[1], n[2] * n[1]]));
  return [cross(up, n), up];
}

export function corners(lo, hi, side) {
  const [x0, y0, z0] = lo, [x1, y1, z1] = hi;
  return {
    top: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]],
    bottom: [[x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0]],
    front: [[x0, y1, z1], [x1, y1, z1], [x1, y0, z1], [x0, y0, z1]],
    back: [[x1, y1, z0], [x0, y1, z0], [x0, y0, z0], [x1, y0, z0]],
    east: [[x1, y1, z1], [x1, y1, z0], [x1, y0, z0], [x1, y0, z1]],
    west: [[x0, y1, z0], [x0, y1, z1], [x0, y0, z1], [x0, y0, z0]],
  }[side];
}

const PROJ = { mode: "proj" };

function outward(fs, textures, lo, hi) {
  const c = [0, 1, 2].map((i) => (lo[i] + hi[i]) / 2);
  return fs.map(([key, pts]) => {
    let n = polyNormal(pts);
    const mid = [0, 1, 2].map((i) => pts.reduce((s, p) => s + p[i], 0) / pts.length);
    if (dot(n, sub(mid, c)) < 0) n = [-n[0], -n[1], -n[2]];
    return { key, pts, n, tex: textures[key] || PROJ };
  });
}

// A part turned about the vertical: turn (degrees, clockwise seen from above)
// about pivot [x, z] (its middle if none) - voxel_edit.turn_of
const TURN = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] };
export function turnOf(part) {
  const deg = (((part.turn || 0) % 360) + 360) % 360;
  if (!deg) return null;
  let cs;
  if (TURN[deg]) cs = TURN[deg];
  else {
    const r = Math.sqrt(0.5);
    cs = { 45: [r, r], 135: [-r, r], 225: [-r, -r], 315: [r, -r] }[deg]
      || [Math.cos(deg * Math.PI / 180), Math.sin(deg * Math.PI / 180)];
  }
  let px, pz;
  if (part.pivot) [px, pz] = part.pivot;
  else {
    const pts = localFaces(part).flatMap((f) => f.pts);
    px = (Math.min(...pts.map((p) => p[0])) + Math.max(...pts.map((p) => p[0]))) / 2;
    pz = (Math.min(...pts.map((p) => p[2])) + Math.max(...pts.map((p) => p[2]))) / 2;
  }
  return [cs[0], cs[1], px, pz];
}

// A part's faces: [{key, pts, n (outward), tex}], turned
// (lpts, ln: the face before the part is turned - what its texture is laid on)
export function shapeFaces(part) {
  const faces = localFaces(part);
  const r = rotator(part);
  return faces.map((f) => ({ ...f, lpts: f.pts, ln: f.n, pts: f.pts.map(r.fwd), n: r.n(f.n) }));
}

// a part's turn as functions: a point turned, turned back, a direction turned
export function rotator(part) {
  if (part.quat) {
    // turned freely: a quaternion about pivot3 (its middle if none)
    const [x, y, z, w] = part.quat.map(Number);
    const m = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
      [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
      [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]];
    let pv;
    if (part.pivot3) pv = part.pivot3.map(Number);
    else {
      const pts = localFaces(part).flatMap((f) => f.pts);
      pv = [0, 1, 2].map((k) => (Math.min(...pts.map((p) => p[k])) + Math.max(...pts.map((p) => p[k]))) / 2);
    }
    const fn = (v) => [0, 1, 2].map((k) => m[k][0] * v[0] + m[k][1] * v[1] + m[k][2] * v[2]);
    // m transposed: turned back
    const bn = (v) => [0, 1, 2].map((k) => m[0][k] * v[0] + m[1][k] * v[1] + m[2][k] * v[2]);
    return {
      turned: true, pivot: pv, m,
      fwd: (p) => { const r = fn([p[0] - pv[0], p[1] - pv[1], p[2] - pv[2]]); return [pv[0] + r[0], pv[1] + r[1], pv[2] + r[2]]; },
      inv: (p) => { const r = bn([p[0] - pv[0], p[1] - pv[1], p[2] - pv[2]]); return [pv[0] + r[0], pv[1] + r[1], pv[2] + r[2]]; },
      n: fn,
    };
  }
  const t = turnOf(part);
  if (!t) return { fwd: (p) => p, inv: (p) => p, n: (v) => v, turned: false };
  const [c, s, px, pz] = t;
  return {
    turned: true,
    fwd: (p) => [px + (p[0] - px) * c - (p[2] - pz) * s, p[1], pz + (p[0] - px) * s + (p[2] - pz) * c],
    inv: (p) => [px + (p[0] - px) * c + (p[2] - pz) * s, p[1], pz - (p[0] - px) * s + (p[2] - pz) * c],
    n: (v) => [v[0] * c - v[2] * s, v[1], v[0] * s + v[2] * c],
  };
}

// a part's faces before it is turned
export function localFaces(part) {
  const t = part.type || "box";
  const faces = part.faces || {};
  if (t === "mesh") {
    const [dx, dy, dz] = part.offset || [0, 0, 0];
    const all = faces.flatMap((f) => f.verts);
    const c = [0, 1, 2].map((i) => all.reduce((s, p) => s + p[i], 0) / Math.max(1, all.length));
    return faces.map((f, k) => {
      let n = polyNormal(f.verts);
      const mid = [0, 1, 2].map((i) => f.verts.reduce((s, p) => s + p[i], 0) / f.verts.length);
      if (dot(n, sub(mid, c)) < -1e-9) n = [-n[0], -n[1], -n[2]];
      return { key: String(k), pts: f.verts.map((p) => [p[0] + dx, p[1] + dy, p[2] + dz]), n, tex: f.tex || PROJ };
    });
  }
  if (t === "prism") {
    // a face pulled out: its outline (base) moved depth along dir (cap), a
    // side for each edge between them (voxel_edit)
    const base = part.base.map((q) => q.map(Number));
    const dv = part.dir.map(Number), dep = Number(part.depth);
    const cap = base.map((q) => [q[0] + dv[0] * dep, q[1] + dv[1] * dep, q[2] + dv[2] * dep]);
    const ccw = dot(polyNormal(base), dv) > 0;
    const out = [
      { key: "base", pts: base, n: [-dv[0], -dv[1], -dv[2]], tex: faces.base || { mode: "none" } },
      { key: "cap", pts: cap, n: dv, tex: faces.cap || PROJ },
    ];
    for (let k = 0; k < base.length; k++) {
      const a = base[k], b = base[(k + 1) % base.length];
      let sn = norm(cross(sub(b, a), dv));
      if (!ccw) sn = [-sn[0], -sn[1], -sn[2]];
      const key = `side_${k}`;
      out.push({ key, pts: [a, b, cap[(k + 1) % base.length], cap[k]], n: sn, tex: faces[key] || PROJ });
    }
    return out;
  }
  const lo = part.min, hi = part.max;
  const [x0, y0, z0] = lo, [x1, y1, z1] = hi;
  if (t === "box") {
    return SIDES.map((s) => ({ key: s, pts: corners(lo, hi, s), n: SIDE_NORMAL[s], tex: faces[s] || PROJ }));
  }
  if (t === "wedge") {
    const rise = part.rise || "n";
    const [t0, t1, l0, l1] = {
      n: [[x0, y0, z0], [x1, y0, z0], [x0, y0, z1], [x1, y0, z1]],
      s: [[x0, y0, z1], [x1, y0, z1], [x0, y0, z0], [x1, y0, z0]],
      w: [[x0, y0, z0], [x0, y0, z1], [x1, y0, z0], [x1, y0, z1]],
      e: [[x1, y0, z0], [x1, y0, z1], [x0, y0, z0], [x0, y0, z1]],
    }[rise];
    const u0 = [t0[0], y1, t0[2]], u1 = [t1[0], y1, t1[2]];
    return outward([
      ["tall", [t0, t1, u1, u0]],
      ["slope", [u0, u1, l1, l0]],
      ["bottom", [t0, t1, l1, l0]],
      ["side_a", [t0, u0, l0]],
      ["side_b", [t1, u1, l1]],
    ], faces, lo, hi);
  }
  if (t === "gable") {
    let fs;
    if ((part.ridge || "x") === "x") {
      const zm = (z0 + z1) / 2, r0 = [x0, y1, zm], r1 = [x1, y1, zm];
      fs = [["slope_a", [r0, r1, [x1, y0, z1], [x0, y0, z1]]],
        ["slope_b", [r1, r0, [x0, y0, z0], [x1, y0, z0]]],
        ["end_a", [[x0, y0, z0], r0, [x0, y0, z1]]],
        ["end_b", [[x1, y0, z1], r1, [x1, y0, z0]]],
        ["bottom", [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]]]];
    } else {
      const xm = (x0 + x1) / 2, r0 = [xm, y1, z0], r1 = [xm, y1, z1];
      fs = [["slope_a", [r1, r0, [x1, y0, z0], [x1, y0, z1]]],
        ["slope_b", [r0, r1, [x0, y0, z1], [x0, y0, z0]]],
        ["end_a", [[x1, y0, z1], r1, [x0, y0, z1]]],
        ["end_b", [[x0, y0, z0], r0, [x1, y0, z0]]],
        ["bottom", [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]]]];
    }
    return outward(fs, faces, lo, hi);
  }
  throw new Error("unknown part type " + t);
}

export function autoShade(n) {
  const ax = [0, 1, 2].reduce((b, i) => (Math.abs(n[i]) > Math.abs(n[b]) ? i : b), 0);
  if (ax === 1) return SHADE.art;
  if (ax === 2) return n[2] > 0 ? SHADE.art : SHADE.back;
  return n[0] > 0 ? SHADE.east : SHADE.west;
}

function textures(tex) {
  const out = [tex];
  if (tex.mode === "split") for (const c of Object.keys(tex.cells || {}).sort()) out.push(tex.cells[c]);
  return out;
}

export function colourList(data) {
  const out = [];
  for (const part of data.parts || []) {
    for (const f of localFaces(part)) {
      for (const t of textures(f.tex)) {
        if (t.mode === "colour") {
          const c = t.rgb.toLowerCase();
          if (!out.includes(c)) out.push(c);
        }
      }
    }
  }
  return out;
}

// {colour: texel centre} and the rows they take, as voxel_edit.edited_art
export function colourLayout(artW, artH, data) {
  const cols = colourList(data);
  const perRow = Math.max(1, Math.floor(artW / 2));
  const uv = {};
  cols.forEach((c, k) => { uv[c] = [(k % perRow) * 2 + 1, artH + Math.floor(k / perRow) * 2 + 1]; });
  const rows = cols.length ? Math.ceil(cols.length / perRow) : 0;
  return { uv, cols, height: artH + 2 * rows, perRow };
}

export function faceUVs(pts, n, tex, colourUV) {
  const mode = tex.mode || "proj";
  if (mode === "proj") return pts.map((p) => [p[0], p[2] - p[1]]);
  if (mode === "uv") return tex.uv.map((t) => [t[0], t[1]]);
  if (mode === "colour") { const c = colourUV[tex.rgb.toLowerCase()]; return pts.map(() => c); }
  if (mode === "rect") {
    const [right, up] = frame(n);
    const s = pts.map((p) => dot(p, right)), t = pts.map((p) => dot(p, up));
    const s0 = Math.min(...s), s1 = Math.max(...s), t0 = Math.min(...t), t1 = Math.max(...t);
    const [u0, v0, u1, v1] = tex.rect;
    return pts.map((_, i) => {
      let a = s1 > s0 ? (s[i] - s0) / (s1 - s0) : 0;
      let b = t1 > t0 ? (t1 - t[i]) / (t1 - t0) : 0;
      if (tex.flip) a = 1 - a;
      for (let k = 0; k < ((tex.rot || 0) % 4 + 4) % 4; k++) [a, b] = [1 - b, a];
      return [u0 + a * (u1 - u0), v0 + b * (v1 - v0)];
    });
  }
  throw new Error("unknown texture mode " + mode);
}

function clip2d(poly, axis, value, keepGreater) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ina = keepGreater ? a[axis] >= value : a[axis] <= value;
    const inb = keepGreater ? b[axis] >= value : b[axis] <= value;
    if (ina) out.push(a);
    if (ina !== inb) {
      const t = (value - a[axis]) / (b[axis] - a[axis]);
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
    }
  }
  return out;
}

// A face as the pieces it is drawn in: [{pts, uvs, tris}] - one, but for an
// area repeated pixel for pixel (rect + repeat): tiles of the area's size
// from the face's top-left corner (voxel_edit.face_pieces)
// A split face's cells: [{cell: "i,j", pts}] - column i from the face's left,
// row j from its top; tex.cuts = [[from the left], [from the top]] in pixels
export function splitCells(pts, n, tex) {
  const [right, up] = frame(n);
  const d = dot(pts[0], n);
  const p2 = pts.map((p) => [dot(p, right), dot(p, up)]);
  const s0 = Math.min(...p2.map((p) => p[0])), s1 = Math.max(...p2.map((p) => p[0]));
  const t0 = Math.min(...p2.map((p) => p[1])), t1 = Math.max(...p2.map((p) => p[1]));
  const cuts = tex.cuts || [[], []];
  const cs = cuts[0] || [], ct = cuts[1] || [];
  const xs = [s0, ...cs.filter((c) => c > 0 && c < s1 - s0).map((c) => s0 + c).sort((a, b) => a - b), s1];
  const ys = [t1, ...ct.filter((c) => c > 0 && c < t1 - t0).map((c) => t1 - c).sort((a, b) => b - a), t0];
  const out = [];
  for (let j = 0; j < ys.length - 1; j++) {
    for (let i = 0; i < xs.length - 1; i++) {
      let poly = p2;
      for (const [axis, value, keep] of [[0, xs[i], true], [0, xs[i + 1], false], [1, ys[j + 1], true], [1, ys[j], false]]) {
        if (!poly.length) break;
        poly = clip2d(poly, axis, value, keep);
      }
      if (poly.length < 3) continue;
      let area = 0;
      for (let k = 0; k < poly.length; k++) {
        const a = poly[k], b = poly[(k + 1) % poly.length];
        area += a[0] * b[1] - b[0] * a[1];
      }
      if (Math.abs(area) < 1e-9) continue;
      out.push({ cell: `${i},${j}`, i, j, pts: poly.map(([sp, tp]) => [0, 1, 2].map((k) => sp * right[k] + tp * up[k] + d * n[k])) });
    }
  }
  return { cells: out, cols: xs.length - 1, rows: ys.length - 1, width: s1 - s0, height: t1 - t0, xs: xs.map((x) => x - s0), ys: ys.map((y) => t1 - y) };
}

export function facePieces(pts, n, tex, colourUV) {
  if (tex.mode === "split") {
    const out = [];
    for (const c of splitCells(pts, n, tex).cells) {
      const sub = (tex.cells || {})[c.cell] || { mode: "proj" };
      if (sub.mode === "none") continue;
      for (const pc of facePieces(c.pts, n, sub, colourUV)) out.push({ ...pc, cell: c.cell });
    }
    return out;
  }
  if (!(tex.mode === "rect" && tex.repeat)) return [{ pts, uvs: faceUVs(pts, n, tex, colourUV), tris: tex.tris || null }];
  const [right, up] = frame(n);
  const d = dot(pts[0], n);
  const p2 = pts.map((p) => [dot(p, right), dot(p, up)]);
  const s0 = Math.min(...p2.map((p) => p[0])), s1 = Math.max(...p2.map((p) => p[0]));
  const t0 = Math.min(...p2.map((p) => p[1])), t1 = Math.max(...p2.map((p) => p[1]));
  const [u0, v0, u1, v1] = tex.rect;
  const tw = u1 - u0, th = v1 - v0;
  if (tw <= 0 || th <= 0) return [];
  const rot = ((tex.rot || 0) % 4 + 4) % 4;
  const cw = rot % 2 ? th : tw, ch = rot % 2 ? tw : th;
  // offset: the face's top-left lies that far right and down into a tile
  const [ox, oy] = tex.offset || [0, 0];
  const os0 = s0 - ox, ot1 = t1 + oy;
  const cols = Math.max(1, Math.ceil((s1 - os0) / cw - 1e-9));
  const rows = Math.max(1, Math.ceil((ot1 - t0) / ch - 1e-9));
  const out = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const cs0 = os0 + i * cw, cs1 = os0 + (i + 1) * cw;
      const ct1 = ot1 - j * ch, ct0 = ot1 - (j + 1) * ch;
      let poly = p2;
      for (const [axis, value, keep] of [[0, cs0, true], [0, cs1, false], [1, ct0, true], [1, ct1, false]]) {
        if (!poly.length) break;
        poly = clip2d(poly, axis, value, keep);
      }
      if (poly.length < 3) continue;
      let area = 0;
      for (let k = 0; k < poly.length; k++) {
        const a = poly[k], b = poly[(k + 1) % poly.length];
        area += a[0] * b[1] - b[0] * a[1];
      }
      if (Math.abs(area) < 1e-9) continue;
      const cpts = [], uvs = [];
      for (const [s, t] of poly) {
        cpts.push([0, 1, 2].map((k) => s * right[k] + t * up[k] + d * n[k]));
        let a = (s - cs0) / cw, b = (ct1 - t) / ch;
        if (tex.flip) a = 1 - a;
        for (let r = 0; r < rot; r++) [a, b] = [1 - b, a];
        uvs.push([u0 + a * tw, v0 + b * th]);
      }
      out.push({ pts: cpts, uvs, tris: null });
    }
  }
  return out;
}

export function triangulate(pts, n) {
  const [right, up] = frame(n);
  const p2 = pts.map((p) => [dot(p, right), dot(p, up)]);
  let idx = pts.map((_, i) => i);
  let area = 0;
  for (let i = 0; i < p2.length; i++) {
    const a = p2[i], b = p2[(i + 1) % p2.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  if (area < 0) idx.reverse();
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const inside = (p, a, b, c) => cr(a, b, p) >= -1e-9 && cr(b, c, p) >= -1e-9 && cr(c, a, p) >= -1e-9;
  const same = (p, q) => p[0] === q[0] && p[1] === q[1];
  const tris = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let cut = false;
    for (let k = 0; k < idx.length; k++) {
      const i0 = idx[(k - 1 + idx.length) % idx.length], i1 = idx[k], i2 = idx[(k + 1) % idx.length];
      const a = p2[i0], b = p2[i1], c = p2[i2];
      const c3 = cr(a, b, c);
      if (Math.abs(c3) < 1e-9) { idx.splice(k, 1); cut = true; break; }
      if (c3 < 0) continue;
      let blocked = false;
      for (const j of idx) {
        if (j === i0 || j === i1 || j === i2) continue;
        const p = p2[j];
        if (same(p, a) || same(p, b) || same(p, c)) continue;
        if (inside(p, a, b, c)) { blocked = true; break; }
      }
      if (blocked) continue;
      tris.push([i0, i1, i2]);
      idx.splice(k, 1);
      cut = true;
      break;
    }
    if (!cut) break;
  }
  if (idx.length === 3) {
    const [a, b, c] = idx.map((i) => p2[i]);
    if (Math.abs(cr(a, b, c)) > 1e-9) tris.push([...idx]);
  } else if (idx.length > 3) {
    for (let k = 1; k < idx.length - 1; k++) tris.push([idx[0], idx[k], idx[k + 1]]);
  }
  return tris;
}

// Everything a renderer needs: flat arrays, and which part and face each
// triangle is
// gba: only what the GBA's view is judged on (not the real depth behind the
// drawing: tags ~depth, ~behind - vb.ortho_check)
export function buildArrays(data, artW, artH, gba = false) {
  const lay = colourLayout(artW, artH, data);
  const H = lay.height;
  const pos = [], uv = [], col = [], owner = [];
  (data.parts || []).forEach((part, pi) => {
    const r = rotator(part);
    // textured as it stands before it is turned: the texture turns with it
    for (const f of localFaces(part)) {
      if (f.tex.mode === "none" || f.pts.length < 3) continue;
      if (gba && f.tex.tag && (f.tex.tag.includes("~depth") || f.tex.tag.includes("~behind"))) continue;
      const rn = r.n(f.n);
      const shade = f.tex.shade ?? autoShade(rn);
      let pieces;
      try { pieces = facePieces(f.pts, f.n, f.tex, lay.uv); } catch (e) { continue; }
      for (const pc0 of pieces) {
        const pc = r.turned ? { ...pc0, pts: pc0.pts.map(r.fwd) } : pc0;
        for (const t of pc.tris || triangulate(pc.pts, rn)) {
          for (const i of t) {
            pos.push(pc.pts[i][0], pc.pts[i][1], pc.pts[i][2]);
            uv.push(pc.uvs[i][0] / artW, pc.uvs[i][1] / H);
            col.push(shade, shade, shade);
          }
          owner.push([pi, pc.cell ? `${f.key}|${pc.cell}` : f.key]);
        }
      }
    }
  });
  return { pos, uv, col, owner, height: H, colours: lay };
}

export function bounds(part) {
  // as it stands, turned
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const f of shapeFaces(part)) for (const p of f.pts) {
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  return [lo, hi];
}

// a part's own box, before it is turned
export function localBounds(part) {
  if (part.min && part.type !== "mesh" && part.type !== "prism") return [part.min.slice(), part.max.slice()];
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const f of localFaces(part)) for (const p of f.pts) {
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  return [lo, hi];
}

// The texture of a piece cut out of a face (its corners newPts) that draws it
// as the face drew it there: an area narrowed to the piece's part of it, a
// tiled area carrying on its tiles, an original texture read off at the
// piece's corners. The drawing and colours draw it the same as they are.
export function pieceTex(tex, pts, n, newPts) {
  const t = JSON.parse(JSON.stringify(tex));
  delete t.tris;
  const [right, up] = frame(n);
  const box = (ps) => {
    const s = ps.map((p) => dot(p, right)), tt = ps.map((p) => dot(p, up));
    return [Math.min(...s), Math.max(...s), Math.min(...tt), Math.max(...tt)];
  };
  if (t.mode === "rect" && t.repeat) {
    const [s0, , , t1] = box(pts), [ns0, , , nt1] = box(newPts);
    const [u0, v0, u1, v1] = t.rect;
    const rot = ((t.rot || 0) % 4 + 4) % 4;
    const cw = rot % 2 ? v1 - v0 : u1 - u0, ch = rot % 2 ? u1 - u0 : v1 - v0;
    const [ox, oy] = t.offset || [0, 0];
    const mod = (a, m) => Math.round((((a % m) + m) % m) * 1000) / 1000;
    const off = [mod(ox + (ns0 - s0), cw), mod(oy + (t1 - nt1), ch)];
    if (off[0] || off[1]) t.offset = off; else delete t.offset;
    return t;
  }
  if (t.mode === "rect" || t.mode === "uv") {
    // the old face's texture map, read at the piece's corners
    const uvs = faceUVs(pts, n, tex, {});
    const p2 = pts.map((p) => [dot(p, right), dot(p, up)]);
    let A = null;
    for (let i = 1; i < p2.length - 1 && !A; i++) {
      for (let j = i + 1; j < p2.length && !A; j++) {
        const e1 = [p2[i][0] - p2[0][0], p2[i][1] - p2[0][1]], e2 = [p2[j][0] - p2[0][0], p2[j][1] - p2[0][1]];
        const det = e1[0] * e2[1] - e1[1] * e2[0];
        if (Math.abs(det) > 1e-9) A = { i, j, e1, e2, det };
      }
    }
    if (!A) return t;
    const at = (p) => {
      const q = [dot(p, right) - p2[0][0], dot(p, up) - p2[0][1]];
      const a = (q[0] * A.e2[1] - q[1] * A.e2[0]) / A.det, b = (A.e1[0] * q[1] - A.e1[1] * q[0]) / A.det;
      return [0, 1].map((k) => uvs[0][k] + a * (uvs[A.i][k] - uvs[0][k]) + b * (uvs[A.j][k] - uvs[0][k]));
    };
    const r3 = (v) => Math.round(v * 1000) / 1000;
    if (t.mode === "uv") {
      t.uv = newPts.map((p) => at(p).map(r3));
      return t;
    }
    // an area stretched: the piece's box is a smaller area, turned the same
    const [ns0, ns1, nt0, nt1] = box(newPts);
    const cs = [[ns0, nt0], [ns1, nt0], [ns1, nt1], [ns0, nt1]].map(([sp, tp]) =>
      at([0, 1, 2].map((k) => sp * right[k] + tp * up[k])));
    t.rect = [Math.min(...cs.map((c) => c[0])), Math.min(...cs.map((c) => c[1])),
      Math.max(...cs.map((c) => c[0])), Math.max(...cs.map((c) => c[1]))].map(r3);
    return t;
  }
  return t;
}
