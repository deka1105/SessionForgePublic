// Bridge for extension popups; used by shim.js. Exposes only which tab the
// popup was opened over, and a request to open a tab (validated in main).
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("__sessionforge", {
  // Asked over IPC: a popup can share a renderer process that is already
  // running, so per-window launch arguments aren't reliable.
  activeTabId: ipcRenderer.sendSync("extensions:popup-active-tab"),
  openTab: url => ipcRenderer.send("extensions:popup-open-tab", String(url)),
});
