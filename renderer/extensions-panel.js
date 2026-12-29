// SessionForge Browser — extensions UI: toolbar icons and the manager dialog.

const extensionsUI = (() => {
  let list = [];
  const activeTab = () => state.tabs.find(t => t.id === state.activeTab);
  // Electron prefixes errors from the main process; show only the message.
  const messageOf = e => e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, "");
  const setStatus = (text, isError = false) => {
    $("extStatus").textContent = text;
    $("extStatus").classList.toggle("error", isError);
  };

  function icon(x) {
    return x.icon ? el("img", { src: x.icon, alt: "" }) : el("span", { textContent: x.name[0]?.toUpperCase() ?? "?" });
  }

  function openPopup(x, anchor) {
    const tab = activeTab();
    if (!tab) return;
    const r = anchor.getBoundingClientRect();
    window.api.openExtensionPopup({
      id: x.id, sessionId: tab.sessionId, x: r.right, y: r.bottom + 4,
      tabId: tab.webview && tab.domReady ? tab.webview.getWebContentsId() : 0,
    });
  }

  function openOptions(x) {
    const sessionId = activeTab()?.sessionId ?? state.sessions[0]?.id;
    if (!sessionId) return;
    $("extensionsModal").close();
    openTab(sessionId, `chrome-extension://${x.id}/${x.options.replace(/^\.?\//, "")}`);
  }

  function render() {
    $("extButtons").replaceChildren(...list.filter(x => x.enabled && x.popup).map(x => {
      const btn = el("button", { className: "ext-btn", title: x.name }, icon(x));
      btn.onclick = () => openPopup(x, btn);
      return btn;
    }));

    $("extList").replaceChildren(...list.map(x => {
      const toggle = el("input", { type: "checkbox", checked: x.enabled, title: "Enabled" });
      toggle.onchange = () => act(() => window.api.setExtensionEnabled(x.id, toggle.checked),
        `${x.name} is ${toggle.checked ? "on" : "off"}. Reload open pages to apply.`);
      const remove = el("button", { type: "button", textContent: "Remove" });
      remove.onclick = () => {
        if (remove.textContent === "Remove") { remove.textContent = "Remove?"; return; }   // second click confirms
        act(() => window.api.removeExtension(x.id), `Removed ${x.name}.`);
      };
      const info = el("div", { className: "ext-info" },
        el("div", { className: "ext-name", textContent: `${x.name} ${x.version}` }));
      if (x.limited?.length) info.append(el("div", { className: "ext-note", textContent: `May be limited, not supported: ${x.limited.join(", ")}` }));
      const row = el("li", { className: "ext-row" }, el("span", { className: "ext-icon" }, icon(x)), info);
      if (x.options && x.enabled) {
        const options = el("button", { type: "button", textContent: "Options" });
        options.onclick = () => openOptions(x);
        row.append(options);
      }
      row.append(remove, toggle);
      return row;
    }));
    if (!list.length) $("extList").append(el("li", { className: "hint", textContent: "No extensions yet." }));
  }

  async function refresh() { list = await window.api.listExtensions(); render(); }

  let working = false;
  async function act(fn, done, busyText = "") {
    if (working) return;
    working = true;
    setStatus(busyText);
    try {
      const result = await fn();
      setStatus(result ? (typeof done === "function" ? done(result) : done) : "");
    } catch (e) { setStatus(messageOf(e), true); }
    working = false;
    await refresh();
  }
  const added = x => `Added ${x.name}. Reload open pages to use it.`;

  $("extensionsBtn").onclick = () => { setStatus(""); refresh(); $("extensionsModal").showModal(); };
  $("extClose").onclick  = () => $("extensionsModal").close();
  $("extStoreForm").onsubmit = (e) => {
    e.preventDefault();
    const input = $("extStoreInput").value.trim();
    if (!input) return;
    act(() => window.api.addStoreExtension(input), x => { $("extStoreInput").value = ""; return added(x); }, "Downloading…");
  };
  $("extFolder").onclick = () => act(() => window.api.addLocalExtension("folder"), added);
  $("extFile").onclick   = () => act(() => window.api.addLocalExtension("file"), added);
  window.api.onExtensionOpenTab(({ sessionId, url }) => openTab(sessionId, url));

  refresh();
  return { refresh };
})();
