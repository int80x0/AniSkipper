(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.scripting || !api?.permissions) return;

  const RULES_KEY = "aniskipper.allowedSites";
  const SCRIPT_ID = "aniskipper-allowed-pages";
  let queue = Promise.resolve();

  function rulePattern(rule) {
    if (typeof rule !== "string") return null;
    try {
      const url = new URL(rule);
      if (url.protocol !== "https:" && url.protocol !== "http:") return null;
      return `${url.protocol}//${url.hostname}/*`;
    } catch {
      return null;
    }
  }

  async function sync() {
    const values = await api.storage.local.get(RULES_KEY);
    const rules = Array.isArray(values[RULES_KEY]) ? values[RULES_KEY] : [];
    const patterns = [...new Set(rules.map(rulePattern).filter(Boolean))].sort();
    const included = await Promise.all(patterns.map((pattern) =>
      api.permissions.contains({ origins: [pattern] })
    ));
    const matches = patterns.filter((_, index) => included[index]);
    const [existing] = await api.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
    if (matches.length === 0) {
      if (existing) await api.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
      return;
    }
    const registration = {
      id: SCRIPT_ID,
      js: ["content/content-script.js"],
      matches,
      allFrames: true,
      runAt: "document_idle",
      persistAcrossSessions: true
    };
    if (!existing) {
      await api.scripting.registerContentScripts([registration]);
    } else if (JSON.stringify([...existing.matches].sort()) !== JSON.stringify(matches)) {
      await api.scripting.updateContentScripts([registration]);
    }
  }

  function synchronize() {
    const result = queue.then(sync);
    queue = result.catch(() => {});
    return result;
  }

  function refresh() {
    void synchronize().catch(() => console.warn("AniSkipper could not update page access."));
  }

  api.runtime.onInstalled.addListener((details) => {
    refresh();
    if (details?.reason === "install" && api.tabs?.create) {
      void api.tabs.create({ url: api.runtime.getURL("popup/popup.html") + "#setup", active: true }).catch(() => {});
    }
  });
  api.runtime.onStartup.addListener(refresh);
  api.permissions.onAdded.addListener(refresh);
  api.permissions.onRemoved.addListener(() => {
    refresh();
    // Revocation does not unload previously injected content scripts.
    void api.tabs.query({}).then((tabs) => Promise.allSettled(tabs
      .filter((tab) => Number.isInteger(tab.id))
      .map((tab) => api.tabs.sendMessage(tab.id, { type: "ANISKIPPER_INVALIDATE_PERMISSION" }))
    )).catch(() => {});
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.prototype.hasOwnProperty.call(changes, RULES_KEY)) refresh();
  });
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== "ANISKIPPER_SYNC_SITE_ACCESS") return;
    if (sender?.tab) {
      const page = api.runtime.getURL?.("popup/popup.html");
      if (!page || !(sender.url === page || sender.url?.startsWith(page + "#"))) return;
    }
    synchronize().then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  });
})();
