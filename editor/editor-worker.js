/*
 * The web model editor's worker: the port's own model generator and the
 * editor's store (scripts/model_editor/store.py), run under Pyodide on a
 * tree rebuilt from the player's ROM, as the web builder rebuilds it.
 *
 * In:  {type: "start", rom: Uint8Array, pyodide: indexURL}
 *      {type: "call", id, method, args}
 * Out: {type: "progress", message}, {type: "ready", title} or
 *      {type: "error", message}; {type: "result", id, out} (JSON text).
 *
 * The ROM stays in this worker's memory; nothing about it is sent anywhere.
 */
let py = null;

function post(msg) { self.postMessage(msg); }

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === "start") {
    try {
      await start(m.rom, m.pyodide);
    } catch (e) {
      post({ type: "error", message: String((e && e.message) || e) });
    }
  } else if (m.type === "call") {
    let out;
    try {
      py.globals.set("call_method", m.method);
      py.globals.set("call_args", JSON.stringify(m.args || []));
      out = py.runPython("STORE.call(call_method, call_args)");
    } catch (e) {
      out = JSON.stringify({ error: String((e && e.message) || e) });
    }
    post({ type: "result", id: m.id, out });
  }
};

async function start(rom, indexURL) {
  post({ type: "progress", message: "Starting Python in your browser…" });
  importScripts(indexURL + "pyodide.js");
  // quiet: the generator reports every cell it reads
  py = await loadPyodide({ indexURL, stdout: () => {}, stderr: () => {} });
  post({ type: "progress", message: "Loading the image library…" });
  await py.loadPackage(["lzma", "Pillow"]);
  post({ type: "progress", message: "Downloading the model generator…" });
  const r = await fetch("editor-payload.zip", { cache: "no-cache" });
  if (!r.ok) throw new Error("The editor's files could not be downloaded (HTTP " + r.status + ").");
  py.unpackArchive(await r.arrayBuffer(), "zip", { extractDir: "/editor" });
  py.FS.mkdirTree("/rom");
  py.FS.writeFile("/rom/rom.gba", rom);
  post({ type: "progress", message: "Reading the maps and tiles from your ROM…" });
  const title = py.runPython(`
import json, os, shutil, sys
from pathlib import Path
sys.path.insert(0, "/editor/python")
from emerald3ds_builder.rom import load_rom
from emerald3ds_builder.recipe import Recipe
from emerald3ds_builder.vtree import build_tree
rom = load_rom(Path("/rom/rom.gba"))
recipe = Path("/editor/recipes") / (rom.sha1 + ".recipe")
if not recipe.exists():
    raise ValueError("This ROM is not one the editor reads: it needs Pokemon FireRed or "
                     "LeafGreen, USA version 1.0.")
build_tree(rom.data, Recipe.load(recipe), Path("/tree"), None)
shutil.copytree("/editor/3ds_port", "/tree/3ds_port", dirs_exist_ok=True)
os.chdir("/tree/3ds_port/scripts")
sys.path.insert(0, "/tree/3ds_port/scripts")
sys.path.insert(0, "/tree/3ds_port/scripts/model_editor")
rom.title
`);
  post({ type: "progress", message: "Building every 3D model (a minute or two)…" });
  const res = JSON.parse(py.runPython(`
import json, store
STORE = store.Store(store.MemoryEdits())
STORE.load(place=False)
json.dumps({"ready": STORE.ready, "error": STORE.error})
`));
  if (!res.ready) throw new Error(res.error || "The models could not be built.");
  post({ type: "ready", title });
}
