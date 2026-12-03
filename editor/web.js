// The web model editor: the models built in this browser from the player's
// own ROM (editor-worker.js), the edits kept in the project's repository on
// GitHub. Loaded before app.js, whose backend it is.

const CDN = "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/";
const REPO = { owner: "LarsArvid27", repo: "3DSFireRed", branch: "main",
  dir: "3ds_port/assets/voxel/edited" };
const TOKEN_KEY = "modelEditor.githubToken";
const $ = (id) => document.getElementById(id);

// ── the worker ─────────────────────────────────────────────────────────
let worker = null;
let seq = 0;
const waiting = new Map();
let onProgress = () => {};
let readyResolve, readyReject;

function call(method, ...args) {
  return new Promise((ok, bad) => {
    const id = ++seq;
    waiting.set(id, { ok, bad });
    worker.postMessage({ type: "call", id, method, args });
  });
}

function startWorker(rom) {
  worker = new Worker("editor-worker.js");
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "progress") onProgress(m.message);
    else if (m.type === "ready") readyResolve(m.title);
    else if (m.type === "error") readyReject(new Error(m.message));
    else if (m.type === "result") {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      const r = JSON.parse(m.out);
      if (r.error !== undefined) w.bad(new Error(r.error)); else w.ok(r.ok);
    }
  };
  worker.onerror = (e) => readyReject(new Error(e.message || "The editor stopped."));
  const params = new URLSearchParams(location.search);
  worker.postMessage({ type: "start", rom, pyodide: params.get("pyodide") || CDN });
  return new Promise((ok, bad) => { readyResolve = ok; readyReject = bad; });
}

// ── GitHub: where the edits are kept ───────────────────────────────────
const gh = {
  shas: {},
  token: () => localStorage.getItem(TOKEN_KEY) || "",
  async req(method, path, body, accept) {
    // the repository itself is its bare URL: a trailing "/" is not an API path
    const url = `https://api.github.com/repos/${REPO.owner}/${REPO.repo}` + (path ? "/" + path : "");
    let r;
    try {
      r = await gh.fetch(url, method, body, accept);
    } catch (e) {
      throw new Error("Could not reach GitHub (" + e.message + "): an ad blocker, the browser's tracking protection or this network may be stopping it");
    }
    return gh.answer(r, accept);
  },
  fetch(url, method, body, accept) {
    return fetch(url, {
      method,
      headers: {
        Authorization: "Bearer " + gh.token(),
        Accept: accept || "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  },
  async answer(r, accept) {
    if (r.status === 404) return null;
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const e = new Error((j.message || r.statusText) + ` (GitHub ${r.status})`);
      e.status = r.status;
      throw e;
    }
    return accept && accept.endsWith("raw") ? r.text() : r.json();
  },
  async check() {
    const repo = await gh.req("GET", "");
    if (!repo) throw new Error("This token cannot see " + REPO.owner + "/" + REPO.repo);
    if (repo.permissions && !repo.permissions.push) throw new Error("This token cannot write to the repository");
    return true;
  },
  async load() {
    const list = await gh.req("GET", `contents/${REPO.dir}?ref=${REPO.branch}`);
    const edits = {};
    gh.shas = {};
    for (const f of list || []) {
      if (!f.name.endsWith(".json")) continue;
      const name = f.name.slice(0, -5);
      const text = await gh.req("GET", `contents/${REPO.dir}/${f.name}?ref=${REPO.branch}`, null,
        "application/vnd.github.raw");
      try { edits[name] = JSON.parse(text); gh.shas[name] = f.sha; } catch (e) { /* not ours */ }
    }
    return edits;
  },
  async put(name, text) {
    const path = `contents/${REPO.dir}/${name}.json`;
    const send = (sha) => gh.req("PUT", path, {
      message: `Model editor: ${name}`, branch: REPO.branch,
      content: b64(text), ...(sha ? { sha } : {}),
    });
    let r;
    try { r = await send(gh.shas[name]); } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      // changed on GitHub since: take its version's id and write over it
      const cur = await gh.req("GET", `${path}?ref=${REPO.branch}`);
      r = await send(cur && cur.sha);
    }
    gh.shas[name] = r.content.sha;
  },
  async remove(name) {
    let sha = gh.shas[name];
    const path = `contents/${REPO.dir}/${name}.json`;
    if (!sha) {
      const cur = await gh.req("GET", `${path}?ref=${REPO.branch}`);
      if (!cur) return;
      sha = cur.sha;
    }
    await gh.req("DELETE", path, { message: `Model editor: back to the generated ${name}`, branch: REPO.branch, sha });
    delete gh.shas[name];
  },
};

function b64(text) {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// as voxel_edit.save writes them: keys sorted, one space of indent
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]);
    return o;
  }
  return v;
}

// ── the ROM, kept in this browser if asked ─────────────────────────────
function idb() {
  return new Promise((ok, bad) => {
    const r = indexedDB.open("model-editor", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("files");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
}
async function idbGet(key) {
  try {
    const db = await idb();
    return await new Promise((ok) => {
      const q = db.transaction("files").objectStore("files").get(key);
      q.onsuccess = () => ok(q.result || null);
      q.onerror = () => ok(null);
    });
  } catch (e) { return null; }
}
async function idbPut(key, value) {
  try {
    const db = await idb();
    await new Promise((ok) => {
      const t = db.transaction("files", "readwrite");
      if (value == null) t.objectStore("files").delete(key); else t.objectStore("files").put(value, key);
      t.oncomplete = ok;
      t.onerror = ok;
    });
  } catch (e) { /* private browsing: not kept */ }
}
const romTitle = (bytes) => new TextDecoder().decode(bytes.subarray(0xA0, 0xAC)).replace(/\0+$/, "");

// ── the start: pick the ROM, connect GitHub ────────────────────────────
function startPanel(remembered) {
  const box = $("loading");
  box.innerHTML = `
  <div class="start">
    <h1>Model editor</h1>
    <p class="muted">For FireRed &amp; LeafGreen 3DS. The models are built here, in your browser,
      from your own copy of the game: nothing is uploaded.</p>
    <div class="step">
      <b>1. Your ROM</b> <span class="muted small">Pokémon FireRed or LeafGreen, USA 1.0</span>
      ${remembered ? `<div class="row"><button id="s-remembered" class="primary">Use ${remembered}</button>
        <span class="muted small">kept in this browser</span></div>` : ""}
      <div class="row"><input id="s-rom" type="file" accept=".gba,.bin"></div>
      <label class="row small"><input id="s-keep" type="checkbox" checked> Keep it in this browser for next time</label>
    </div>
    <div class="step">
      <b>2. GitHub</b> <span class="muted small">to save into ${REPO.owner}/${REPO.repo}</span>
      <div class="row"><input id="s-token" type="password" placeholder="Fine-grained token (github_pat_…)" autocomplete="off">
        <button id="s-check">Check</button></div>
      <div class="muted small" id="s-token-note"></div>
      <details class="small"><summary>How to make one</summary>
        <ol>
          <li>Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">github.com → Settings → Developer settings → Fine-grained tokens → Generate new token</a>.</li>
          <li>Repository access: <i>Only select repositories</i> → <b>${REPO.repo}</b>.</li>
          <li>Permissions → Repository → <b>Contents: Read and write</b>.</li>
          <li>Generate, copy it, paste it here. It is kept in this browser only.</li>
        </ol>
      </details>
      <div class="muted small">Without one you can still look and try things; Save asks for it.</div>
    </div>
    <div id="s-status" class="small"></div>
    <p class="muted small">Part of FireRed &amp; LeafGreen 3DS, based on Emerald 3DS by ZallaxDev
      (CC BY-NC-SA). Python runs here through Pyodide, three.js draws the views.</p>
  </div>`;
  const tok = $("s-token");
  tok.value = gh.token();
  const note = $("s-token-note");
  if (gh.token()) note.textContent = "A token is set.";
  $("s-check").onclick = async () => {
    localStorage.setItem(TOKEN_KEY, tok.value.trim());
    note.textContent = "Checking…";
    try { await gh.check(); note.innerHTML = '<span style="color:var(--ok)">It can save to the repository.</span>'; } catch (e) { note.innerHTML = `<span class="error">${e.message}</span>`; }
  };
  tok.addEventListener("change", () => localStorage.setItem(TOKEN_KEY, tok.value.trim()));
  return new Promise((ok) => {
    $("s-rom").addEventListener("change", async () => {
      const f = $("s-rom").files[0];
      if (!f) return;
      const bytes = new Uint8Array(await f.arrayBuffer());
      if ($("s-keep").checked) await idbPut("rom", bytes); else await idbPut("rom", null);
      ok(bytes);
    });
    if (remembered) $("s-remembered").onclick = async () => ok(await idbGet("rom"));
  });
}

let placedAll = false;
let edits = {};

async function placeInBackground() {
  for (;;) {
    let left;
    try { left = await call("place_some", 6); } catch (e) { return; }
    if (!left) { placedAll = true; return; }
    await new Promise((r) => setTimeout(r, 0));
  }
}

const css = document.createElement("style");
css.textContent = `
  .start { max-width: 560px; text-align: left; background: var(--panel); border: 1px solid var(--line);
    border-radius: 12px; padding: 20px 24px; }
  .start h1 { margin: 0 0 6px; font-size: 20px; }
  .start .step { margin: 16px 0; }
  .start a { color: var(--accent2); }
  .start ol { margin: 6px 0; padding-left: 20px; }
  .start input[type=password] { flex: 1; }`;
document.head.appendChild(css);

window.EDITOR_BACKEND = {
  savedNote: "Saved to GitHub: the next build uses it",
  async start(say) {
    const kept = await idbGet("rom");
    const rom = await startPanel(kept ? romTitle(kept) : null);
    $("loading").innerHTML = '<div><div class="spinner"></div><div id="loading-text"></div><div class="muted small" id="loading-time"></div></div>';
    const t0 = Date.now();
    const timer = setInterval(() => { const el = $("loading-time"); if (el) el.textContent = Math.round((Date.now() - t0) / 1000) + " s"; }, 1000);
    onProgress = (m) => { const el = $("loading-text"); if (el) el.textContent = m; };
    try {
      await startWorker(rom);
      if (gh.token()) {
        onProgress("Reading your saved edits from GitHub…");
        try { edits = await gh.load(); } catch (e) { alert("Could not read the saved edits from GitHub: " + e.message); }
        await call("set_edits", edits);
      }
    } finally { clearInterval(timer); }
    placeInBackground();
  },
  status: async () => ({ ...(await call("status")), placed: placedAll }),
  models: () => call("models"),
  model: (n) => call("model", n),
  artURL: (n) => call("art", n),
  scene: (n) => call("scene", n),
  check: (n, data) => call("check", n, data),
  create: (name, layout, rect) => call("create", name, layout, rect),
  layouts: () => call("layouts"),
  layoutURL: (lid) => call("layout", lid),
  async save(n, data) {
    if (!gh.token()) {
      const t = prompt("Saving goes to GitHub. Paste a fine-grained token with Contents: Read and write on " + REPO.repo + ":");
      if (!t) throw new Error("no GitHub token");
      localStorage.setItem(TOKEN_KEY, t.trim());
    }
    const prepared = await call("prepare", n, data);
    await gh.put(n, JSON.stringify(sortKeys(prepared), null, 1) + "\n");
    return call("save", n, prepared);
  },
  async revert(n) {
    if (gh.token()) await gh.remove(n);
    return call("revert", n);
  },
};
