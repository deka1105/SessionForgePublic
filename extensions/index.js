// Chrome extension support (main process).
//
// An extension is installed once, as a copy under userData/Extensions/<id>,
// and loaded into every identity's partition. Its storage is therefore
// isolated per identity, exactly like cookies are. Partitions are only
// populated when an identity opens its first page, so unused identities don't
// start background workers.
//
// Electron implements a subset of chrome.*. The installed copy is patched to
// run shim.js first, which fills some gaps and keeps missing APIs from
// crashing the extension.

const { app, BrowserWindow, ipcMain, session, dialog, net } = require("electron");
const crypto     = require("node:crypto");
const fs         = require("node:fs");
const path       = require("node:path");
const extractZip = require("extract-zip");

const SHIM = "sessionforge-shim.js";
// Permissions this Electron version honours (measured on 33.4.11).
const SUPPORTED = new Set(("activeTab alarms background clipboardRead clipboardWrite declarativeNetRequest " +
  "declarativeNetRequestWithHostAccess declarativeNetRequestFeedback idle management offscreen power scripting " +
  "storage system.cpu system.display system.memory system.storage tabs unlimitedStorage webRequest webRequestBlocking").split(" "));

const root     = () => path.join(app.getPath("userData"), "Extensions");
const listFile = () => path.join(app.getPath("userData"), "extensions.json");
const dirOf    = id => path.join(root(), id);

function loadList() {
  try { return JSON.parse(fs.readFileSync(listFile(), "utf8")); } catch { return []; }
}
function saveList(list) { fs.writeFileSync(listFile(), JSON.stringify(list, null, 2)); }

function readJson(file) {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  try { return JSON.parse(text); }
  catch { return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")); }   // Chrome allows // comments
}

// ─── Packages ─────────────────────────────────────────────────────────────

/** Chrome's extension id: first 16 bytes of sha256(public key), written a–p. */
function idFromKey(der) {
  return [...crypto.createHash("sha256").update(der).digest("hex").slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/** Minimal protobuf reader: yields [fieldNumber, bytes] for length-delimited fields. */
function* protoFields(buf) {
  let i = 0;
  const varint = () => {
    let v = 0, mul = 1, b;
    do { b = buf[i++]; if (b === undefined) throw new Error("Corrupt .crx header"); v += (b & 127) * mul; mul *= 128; } while (b & 128);
    return v;
  };
  while (i < buf.length) {
    const tag = varint();
    if (tag % 8 !== 2) throw new Error("Corrupt .crx header");
    const len = varint();
    yield [Math.floor(tag / 8), buf.subarray(i, i + len)];
    i += len;
  }
}

/** Verify a CRX3 file's signature; return its zip payload and public key. */
function openCrx(buf) {
  if (buf.length < 12 || buf.readUInt32LE(4) !== 3) throw new Error("Unsupported .crx version");
  const headerEnd = 12 + buf.readUInt32LE(8);
  const zip = buf.subarray(headerEnd);
  const proofs = [];
  let signed;
  for (const [n, bytes] of protoFields(buf.subarray(12, headerEnd))) {
    if (n === 2 || n === 3) proofs.push(Object.fromEntries(protoFields(bytes)));   // {1: key, 2: signature}
    if (n === 10000) signed = bytes;
  }
  if (!signed) throw new Error("The .crx file is not signed");
  const crxId = Object.fromEntries(protoFields(signed))[1];
  const proof = proofs.find(p => p[1] && crypto.createHash("sha256").update(p[1]).digest().subarray(0, 16).equals(crxId));
  if (!proof) throw new Error("The .crx signature doesn't match its id");

  const size = Buffer.alloc(4);
  size.writeUInt32LE(signed.length);
  const data = Buffer.concat([Buffer.from("CRX3 SignedData\0"), size, signed, zip]);
  const key  = crypto.createPublicKey({ key: proof[1], format: "der", type: "spki" });
  if (!crypto.verify("sha256", data, key, proof[2])) throw new Error("The .crx signature is invalid");
  return { zip, key: proof[1] };
}

async function unpack(buf, dir) {
  let zip = buf, key = null;
  if (buf.subarray(0, 4).toString("latin1") === "Cr24") ({ zip, key } = openCrx(buf));
  const tmp = `${dir}.zip`;
  fs.writeFileSync(tmp, zip);
  try { await extractZip(tmp, { dir }); } finally { fs.rmSync(tmp, { force: true }); }
  return key;
}

async function downloadFromStore(id) {
  const url = "https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx3" +
    `&prodversion=${process.versions.chrome}&x=${encodeURIComponent(`id=${id}&installsource=ondemand&uc`)}`;
  const res = await net.fetch(url);
  const buf = res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
  if (!buf.length) throw new Error("The Chrome Web Store has no compatible download for this extension");
  return buf;
}

// ─── Patching the installed copy ──────────────────────────────────────────

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.isFile() ? [p] : [];
  });
}

function addShim(dir, manifest) {
  fs.copyFileSync(path.join(__dirname, "shim.js"), path.join(dir, SHIM));
  const wanted = [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])]
    .filter(p => typeof p === "string" && /^[a-zA-Z]+$/.test(p));
  if (manifest.commands) wanted.push("commands");
  const names = JSON.stringify([...new Set([...wanted, "windows"])]);
  fs.appendFileSync(path.join(dir, SHIM), `\n__sessionforgeShim(${names});\n`);

  const bg = manifest.background;
  if (bg?.service_worker) {
    const target  = "/" + bg.service_worker.replace(/^\.?\//, "");
    const wrapper = "sessionforge-worker.js";
    fs.writeFileSync(path.join(dir, wrapper), bg.type === "module"
      ? `import "/${SHIM}";\nimport ${JSON.stringify(target)};\n`
      : `importScripts("/${SHIM}", ${JSON.stringify(target)});\n`);
    bg.service_worker = wrapper;
  } else if (bg?.scripts) {
    bg.scripts.unshift(SHIM);
  }
  for (const cs of manifest.content_scripts ?? []) {
    if (cs.js && cs.world !== "MAIN") cs.js.unshift(SHIM);
  }
  const tag = `<script src="/${SHIM}"></script>`;
  for (const file of walk(dir).filter(f => /\.html?$/i.test(f))) {
    const html = fs.readFileSync(file, "utf8");
    const at = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
    const pos = at ? at.index + at[0].length : 0;
    fs.writeFileSync(file, html.slice(0, pos) + tag + html.slice(pos));
  }
}

/** Resolve "__MSG_name__" using the extension's default locale. */
function localize(text, dir, manifest) {
  const m = /^__MSG_(.+)__$/.exec(text ?? "");
  if (!m) return text ?? "";
  try {
    const msgs = readJson(path.join(dir, "_locales", manifest.default_locale, "messages.json"));
    const hit  = Object.keys(msgs).find(k => k.toLowerCase() === m[1].toLowerCase());
    return msgs[hit].message;
  } catch { return m[1]; }
}

function iconDataUrl(dir, manifest) {
  const icons = manifest.icons ?? {};
  const size  = Object.keys(icons).map(Number).sort((a, b) => a - b).find(n => n >= 32) ?? Object.keys(icons).pop();
  try {
    const file = path.join(dir, icons[size]);
    const type = /\.svg$/i.test(file) ? "svg+xml" : "png";
    return `data:image/${type};base64,${fs.readFileSync(file).toString("base64")}`;
  } catch { return null; }
}

// ─── Install ──────────────────────────────────────────────────────────────

async function confirmInstall(win, name, manifest, limited) {
  const hosts = [
    ...(manifest.host_permissions ?? []),
    ...(manifest.permissions ?? []).filter(p => typeof p === "string" && /[:*]/.test(p)),
    ...(manifest.content_scripts ?? []).flatMap(c => c.matches ?? []),
  ];
  const everywhere = hosts.some(h => h === "<all_urls>" || /^(\*|https?):\/\/\*\//.test(h));
  const lines = [
    everywhere ? "It can read and change every page you open, in all your identities."
      : hosts.length ? `It can read and change pages on: ${[...new Set(hosts)].slice(0, 8).join(", ")}${new Set(hosts).size > 8 ? ", …" : ""}`
      : "It doesn't ask for access to any website.",
  ];
  if (limited.length) lines.push(`Parts of it may not work, because SessionForge doesn't support: ${limited.join(", ")}.`);
  const { response } = await dialog.showMessageBox(win, {
    type: "question", message: `Add “${name}”?`, detail: lines.join("\n\n"),
    buttons: ["Add Extension", "Cancel"], defaultId: 0, cancelId: 1,
  });
  return response === 0;
}

/**
 * Install or update. `fill(dir)` puts the unpacked files in an empty directory
 * and may return the package's public key. `source` identifies where it came
 * from, so adding the same source again updates it in place.
 */
async function install(win, source, fill) {
  fs.mkdirSync(root(), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(root(), "tmp-"));
  try {
    const crxKey = await fill(tmp);
    if (!fs.existsSync(path.join(tmp, "manifest.json"))) throw new Error("No manifest.json found. Pick the folder or file that contains it.");
    const manifest = readJson(path.join(tmp, "manifest.json"));
    const list = loadList();
    const previous = list.find(e => e.source === source);

    // A public key pins the id (and so the extension's storage) across updates.
    manifest.key = crxKey?.toString("base64") ?? manifest.key ?? previous?.key ??
      crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const id = idFromKey(Buffer.from(manifest.key, "base64"));

    const name    = localize(manifest.name, tmp, manifest);
    const limited = (manifest.permissions ?? []).filter(p => typeof p === "string" && !/[:*<]/.test(p) && !SUPPORTED.has(p));
    if (!await confirmInstall(win, name, manifest, limited)) return null;

    const action = manifest.action ?? manifest.browser_action ?? manifest.page_action;
    const entry = {
      id, source, key: manifest.key, name, version: manifest.version, limited, enabled: true,
      popup:   action?.default_popup ?? null,
      options: manifest.options_ui?.page ?? manifest.options_page ?? null,
      icon:    iconDataUrl(tmp, manifest),
    };
    addShim(tmp, manifest);
    fs.rmSync(path.join(tmp, "_metadata"), { recursive: true, force: true });   // store-only; Chromium refuses it unpacked
    fs.writeFileSync(path.join(tmp, "manifest.json"), JSON.stringify(manifest, null, 2));

    unloadEverywhere(id);
    fs.rmSync(dirOf(id), { recursive: true, force: true });
    fs.renameSync(tmp, dirOf(id));
    const at = list.findIndex(e => e.id === id);
    if (at >= 0) list[at] = entry; else list.push(entry);
    saveList(list);
    await loadEverywhere(entry);
    return entry;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ─── Loading into identities ──────────────────────────────────────────────

const ready = new Map();   // identity id → promise, once its extensions are loaded
const partition = sessionId => session.fromPartition(`persist:${sessionId}`);

async function loadInto(sessionId, entry) {
  try { await partition(sessionId).loadExtension(dirOf(entry.id)); }
  catch (e) { console.error(`[extensions] ${entry.name} failed to load: ${e.message}`); }
}

/** Load enabled extensions into an identity. Must finish before its first page loads. */
function ensureLoaded(sessionId) {
  if (!ready.has(sessionId)) {
    ready.set(sessionId, Promise.all(loadList().filter(e => e.enabled).map(e => loadInto(sessionId, e))));
  }
  return ready.get(sessionId);
}
function loadEverywhere(entry) {
  return Promise.all([...ready.keys()].map(sid => loadInto(sid, entry)));
}
function unloadEverywhere(id) {
  for (const sid of ready.keys()) {
    const ses = partition(sid);
    if (ses.getExtension(id)) ses.removeExtension(id);
  }
}

// ─── Toolbar popups ───────────────────────────────────────────────────────

const popups = new Map();   // popup webContents id → { sessionId, extId, tabId, parent }

async function openPopup(parent, { id, sessionId, tabId, x, y }) {
  const entry = loadList().find(e => e.id === id && e.enabled);
  if (!entry?.popup) return;
  await ensureLoaded(sessionId);
  const bounds = parent.getContentBounds();
  const right  = Math.round(bounds.x + x);
  const popup = new BrowserWindow({
    parent, x: right - 300, y: Math.round(bounds.y + y), width: 300, height: 200,
    show: false, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    webPreferences: {
      session: partition(sessionId),
      preload: path.join(__dirname, "popup-preload.js"),
      enablePreferredSizeMode: true,
    },
  });
  const wcId = popup.webContents.id;
  popups.set(wcId, { sessionId, extId: id, tabId: Number(tabId) || 0, parent });
  popup.on("closed", () => popups.delete(wcId));
  popup.on("blur", () => { if (!popup.isDestroyed() && !popup.webContents.isDevToolsOpened()) popup.close(); });
  popup.webContents.on("preferred-size-changed", (_e, size) => {   // same limits as Chrome
    const width  = Math.min(800, Math.max(120, size.width));
    const height = Math.min(600, Math.max(40, size.height));
    popup.setBounds({ x: Math.max(bounds.x, right - width), y: Math.round(bounds.y + y), width, height });
  });
  popup.webContents.setWindowOpenHandler(({ url }) => { openTabFrom(wcId, url); return { action: "deny" }; });
  try { await popup.loadURL(`chrome-extension://${id}/${entry.popup.replace(/^\.?\//, "")}`); }
  catch (e) { console.error(`[extensions] popup failed: ${e.message}`); }
  if (!popup.isDestroyed()) popup.show();
}

/** Open a URL requested by a popup as a tab in the popup's identity. */
function openTabFrom(wcId, url) {
  const p = popups.get(wcId);
  if (!p || p.parent.isDestroyed()) return;
  if (!/^https?:\/\//i.test(url) && !url.startsWith(`chrome-extension://${p.extId}/`)) return;
  p.parent.webContents.send("extensions:open-tab", { sessionId: p.sessionId, url });
}

// ─── IPC ──────────────────────────────────────────────────────────────────

function register() {
  const winOf = e => BrowserWindow.fromWebContents(e.sender);

  ipcMain.handle("extensions:list",   () => loadList().map(({ key, ...rest }) => rest));
  ipcMain.handle("extensions:ensure", async (_e, sessionId) => { await ensureLoaded(sessionId); return true; });

  ipcMain.handle("extensions:add-store", async (e, input) => {
    const id = /(?:^|\/)([a-p]{32})(?:$|[/?#])/.exec(String(input).trim())?.[1];
    if (!id) throw new Error("Paste a Chrome Web Store link or a 32-letter extension id");
    const buf = await downloadFromStore(id);
    return install(winOf(e), `store:${id}`, async dir => {
      const key = await unpack(buf, dir);
      if (!key || idFromKey(key) !== id) throw new Error("The download doesn't match the requested extension");
      return key;
    });
  });

  ipcMain.handle("extensions:add-local", async (e, kind) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(winOf(e), kind === "folder"
      ? { title: "Choose the extension's folder", properties: ["openDirectory"] }
      : { title: "Choose a .crx or .zip file", properties: ["openFile"], filters: [{ name: "Extension", extensions: ["crx", "zip"] }] });
    if (canceled || !filePaths.length) return null;
    return addLocal(winOf(e), filePaths[0]);
  });

  ipcMain.handle("extensions:set-enabled", async (_e, id, enabled) => {
    const list = loadList();
    const entry = list.find(x => x.id === id);
    if (!entry) return false;
    entry.enabled = !!enabled;
    saveList(list);
    unloadEverywhere(id);
    if (entry.enabled) await loadEverywhere(entry);
    return true;
  });

  ipcMain.handle("extensions:remove", (_e, id) => {
    const list = loadList();
    if (!list.some(x => x.id === id)) return false;
    unloadEverywhere(id);
    fs.rmSync(dirOf(id), { recursive: true, force: true });
    saveList(list.filter(x => x.id !== id));
    return true;
  });

  ipcMain.handle("extensions:popup", (e, opts) => openPopup(winOf(e), opts));
  ipcMain.on("extensions:popup-active-tab", e => { e.returnValue = popups.get(e.sender.id)?.tabId ?? 0; });
  ipcMain.on("extensions:popup-open-tab", (e, url) => openTabFrom(e.sender.id, String(url)));
}

function addLocal(win, file) {
  return install(win, `file:${file}`, dir => {
    if (!fs.statSync(file).isDirectory()) return unpack(fs.readFileSync(file), dir);
    if (!fs.existsSync(path.join(file, "manifest.json"))) return null;   // don't copy an unrelated folder
    fs.cpSync(file, dir, { recursive: true, filter: src => !/^(\.git|node_modules|_metadata)$/.test(path.basename(src)) });
    return null;
  });
}

module.exports = { register, addLocal };
