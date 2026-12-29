// Runs before an extension's own code in every context (background, pages,
// content scripts). Electron lacks parts of chrome.*; many extensions call
// them unguarded at startup and would crash before doing anything useful.
function __sessionforgeShim(wanted) {
  const chrome = globalThis.chrome;
  if (!chrome?.runtime?.id) return;
  const define = (obj, key, value) => {
    try { Object.defineProperty(obj, key, { value, configurable: true, writable: true }); } catch { /* locked */ }
  };
  const isContentScript = !/^chrome-extension:/.test(globalThis.location?.protocol ?? "");

  // storage.sync has nothing to sync with here: keep that data in storage.local.
  if (chrome.storage?.local) define(chrome.storage, "sync", chrome.storage.local);
  if (isContentScript) return;

  // Inert stand-ins for APIs the extension asked for but Electron doesn't have.
  // Calls that return lists yield an empty one, everything else undefined.
  const stub = name => (...args) => {
    const value = /^(getAll|query|search|get\w*List)$/.test(name) ? [] : undefined;
    const cb = args.at(-1);
    if (typeof cb === "function") { queueMicrotask(() => cb(value)); return undefined; }
    return Promise.resolve(value);
  };
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false, hasListeners: () => false });
  const inert = () => new Proxy({}, {
    get(t, k) {
      if (typeof k !== "string" || k === "then") return undefined;
      return t[k] ??= /^on[A-Z]/.test(k) ? event() : /^[A-Z]/.test(k) ? {} : stub(k);
    },
  });
  // Everything in the manifest is granted at install; nothing more can be.
  if (!chrome.permissions) {
    const m = chrome.runtime.getManifest();
    const all = [...(m.permissions ?? []), ...(m.host_permissions ?? [])];
    const isHost = p => p === "<all_urls>" || p.includes("://");
    const granted = { permissions: all.filter(p => !isHost(p)), origins: all.filter(isHost) };
    const everywhere = granted.origins.some(o => o === "<all_urls>" || /^(\*|https?):\/\/\*\/\*?$/.test(o));
    const has = ({ permissions = [], origins = [] } = {}) =>
      permissions.every(p => granted.permissions.includes(p)) &&
      origins.every(o => everywhere || granted.origins.includes(o));
    const reply = (value, cb) => typeof cb === "function" ? void queueMicrotask(() => cb(value)) : Promise.resolve(value);
    define(chrome, "permissions", {
      getAll:   cb => reply({ permissions: [...granted.permissions], origins: [...granted.origins] }, cb),
      contains: (q, cb) => reply(has(q), cb),
      request:  (q, cb) => reply(has(q), cb),
      remove:   (_q, cb) => reply(false, cb),
      onAdded: event(), onRemoved: event(),
    });
  }
  for (const ns of wanted) {
    let missing;
    try { missing = !chrome[ns]; } catch { missing = false; }   // e.g. userScripts throws unless allowed
    if (missing) define(chrome, ns, inert());
  }
  if (chrome.extension) {
    for (const fn of ["isAllowedFileSchemeAccess", "isAllowedIncognitoAccess"]) {
      if (!chrome.extension[fn]) define(chrome.extension, fn, cb => cb ? void queueMicrotask(() => cb(false)) : Promise.resolve(false));
    }
  }

  // Only popups get this bridge (popup-preload.js).
  const bridge = globalThis.__sessionforge;
  const openTab = url => {
    const abs = new URL(url, globalThis.location.href).href;
    if (bridge) bridge.openTab(abs);
    else globalThis.open?.(abs);          // options pages; background workers can't open tabs
  };
  const settle = (value, cb) => typeof cb === "function" ? void queueMicrotask(() => cb(value)) : Promise.resolve(value);

  if (chrome.tabs) {
    if (!chrome.tabs.create) define(chrome.tabs, "create", (props, cb) => {
      if (props?.url) openTab(props.url);
      return settle({ url: props?.url }, cb);
    });
    // "The active tab" must mean the page the popup was opened over, both for
    // the popup and for the background script it talks to. The popup is told by
    // the bridge and passes it on: through storage.session in MV3, or through
    // localStorage, which MV2 background pages share. (Callback style
    // throughout: MV2 extensions don't get promises.)
    const KEY = "__sessionforgeActiveTab";
    const shared = chrome.storage?.session;
    if (bridge?.activeTabId) {
      if (shared) shared.set({ [KEY]: bridge.activeTabId }, () => void chrome.runtime.lastError);
      else globalThis.localStorage?.setItem(KEY, bridge.activeTabId);
    }
    const activeTabId = () => new Promise(resolve => {
      if (bridge) return resolve(bridge.activeTabId);
      if (!shared) return resolve(Number(globalThis.localStorage?.getItem(KEY)) || 0);
      shared.get(KEY, v => { void chrome.runtime.lastError; resolve(v?.[KEY] ?? 0); });
    });
    const query = chrome.tabs.query.bind(chrome.tabs);
    const ask = info => new Promise(resolve => query(info, tabs => { void chrome.runtime.lastError; resolve(tabs ?? []); }));
    define(chrome.tabs, "query", (info, cb) => {
      const { active, currentWindow, lastFocusedWindow, windowId, ...rest } = info ?? {};
      const result = Promise.all([activeTabId(), ask(rest)]).then(([id, tabs]) => tabs.some(t => t.id === id)
        ? tabs.filter(t => t.id === id || !t.url?.startsWith("chrome-extension://"))
            .map(t => ({ ...t, active: t.id === id }))
            .filter(t => active === undefined || t.active === active)
        : ask(info ?? {}));
      if (typeof cb === "function") { result.then(cb); return undefined; }
      return result;
    });
  }
  if (bridge) define(chrome.runtime, "openOptionsPage", cb => {
    const m = chrome.runtime.getManifest();
    const page = m.options_ui?.page ?? m.options_page;
    if (page) openTab(chrome.runtime.getURL(page));
    return settle(undefined, cb);
  });
}
