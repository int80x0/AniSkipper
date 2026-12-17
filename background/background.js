(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.runtime) {
    return;
  }

  const STORAGE_KEYS = {
    skipSeconds: "aniskipper.skipSeconds",
    allowedSites: "aniskipper.allowedSites",
    embeddedPlayers: "aniskipper.embeddedPlayers"
  };
  const EMBED_ORIGINS = ["http://*/*", "https://*/*"];
  const DEFAULT_SKIP_SECONDS = 90;
  const MIN_SKIP_SECONDS = 5;
  const MAX_SKIP_SECONDS = 600;

  function t(key, substitutions) {
    const message =
      typeof api.i18n?.getMessage === "function" ? api.i18n.getMessage(key, substitutions) : "";
    return message || key;
  }

  function clampSkipSeconds(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_SKIP_SECONDS;
    }
    return Math.min(MAX_SKIP_SECONDS, Math.max(MIN_SKIP_SECONDS, Math.round(parsed)));
  }

  function normalizePath(pathname) {
    const path = pathname || "/";
    if (path === "/") {
      return "/";
    }
    return path.replace(/\/+$/, "") || "/";
  }

  function canonicalizeSiteRule(rawValue, forceRoot = false) {
    if (typeof rawValue !== "string") {
      return null;
    }

    const trimmed = rawValue.trim();
    if (!trimmed) {
      return null;
    }

    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

    let url;
    try {
      url = new URL(candidate);
    } catch (_error) {
      return null;
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }

    const normalizedPath = forceRoot ? "/" : normalizePath(url.pathname);
    return `${url.origin}${normalizedPath === "/" ? "/" : normalizedPath}`;
  }

  function dedupeSiteRules(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    const unique = new Set();
    for (const entry of value) {
      const normalized = canonicalizeSiteRule(String(entry));
      if (normalized) {
        unique.add(normalized);
      }
    }
    return Array.from(unique);
  }

  function isUrlAllowed(urlString, rules) {
    const normalizedRules = dedupeSiteRules(rules);
    if (normalizedRules.length === 0 || typeof urlString !== "string") {
      return false;
    }

    let pageUrl;
    try {
      pageUrl = new URL(urlString);
    } catch (_error) {
      return false;
    }

    if (pageUrl.protocol !== "http:" && pageUrl.protocol !== "https:") {
      return false;
    }

    const pageOrigin = pageUrl.origin;
    const pagePath = normalizePath(pageUrl.pathname);

    for (const rule of normalizedRules) {
      const ruleUrl = new URL(rule);
      if (ruleUrl.origin !== pageOrigin) {
        continue;
      }

      const rulePath = normalizePath(ruleUrl.pathname);
      if (rulePath === "/") {
        return true;
      }
      if (pagePath === rulePath || pagePath.startsWith(`${rulePath}/`)) {
        return true;
      }
    }

    return false;
  }

  // Firefox uses promises; Chrome callbacks work even without promise support.
  // Pick one API form before making the call so an operation is never sent twice.
  function callApi(target, method, ...args) {
    if (globalThis.browser) {
      return target[method](...args);
    }
    return new Promise((resolve, reject) => {
      target[method](...args, (result) => {
        const error = api.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
        } else {
          resolve(result);
        }
      });
    });
  }

  async function storageGet(keys) {
    return (await callApi(api.storage.local, "get", keys)) ?? {};
  }

  async function tabsQuery(queryInfo) {
    return (await callApi(api.tabs, "query", queryInfo)) ?? [];
  }

  function tabsSendMessage(tabId, message, options) {
    return callApi(api.tabs, "sendMessage", tabId, message, ...(options ? [options] : []));
  }

  async function webNavigationGetAllFrames(details) {
    return (await callApi(api.webNavigation, "getAllFrames", details)) ?? [];
  }

  async function resolveSettings() {
    const values = await storageGet([STORAGE_KEYS.skipSeconds, STORAGE_KEYS.allowedSites, STORAGE_KEYS.embeddedPlayers]);
    return {
      skipSeconds: clampSkipSeconds(values[STORAGE_KEYS.skipSeconds]),
      allowedSites: dedupeSiteRules(values[STORAGE_KEYS.allowedSites]),
      embeddedPlayers: values[STORAGE_KEYS.embeddedPlayers] === true
    };
  }

  async function getActiveTab() {
    const activeTabs = await tabsQuery({ active: true, currentWindow: true });
    if (!activeTabs.length || typeof activeTabs[0].id !== "number") {
      return null;
    }
    return activeTabs[0];
  }

  async function hasSitePermission(value) {
    if (typeof value !== "string") return false;
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      return await api.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] });
    } catch {
      return false;
    }
  }

  async function embeddedAccessEnabled(settings) {
    return settings.embeddedPlayers && await api.permissions.contains({ origins: EMBED_ORIGINS });
  }

  function httpOrigin(value) {
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) ? url.origin : null;
    } catch {
      return null;
    }
  }

  async function ensureEmbeddedPlayers(tabId, settings, onlyFrame) {
    if (!api.scripting?.executeScript || !await embeddedAccessEnabled(settings)) return;
    const frames = await webNavigationGetAllFrames({ tabId });
    const top = frames.find((frame) => frame.frameId === 0);
    if (!top || !isUrlAllowed(top.url, settings.allowedSites) || !await hasSitePermission(top.url)) return;
    const topOrigin = httpOrigin(top.url);
    const foreign = frames.filter((frame) => frame.frameId > 0 &&
      (onlyFrame == null || onlyFrame === frame.frameId) &&
      httpOrigin(frame.url) && httpOrigin(frame.url) !== topOrigin &&
      !frame.errorOccurred);
    await Promise.allSettled(foreign.map(async (frame) => {
      // Prefer the document, not a frame number that could have navigated.
      const target = frame.documentId
        ? { tabId, documentIds: [frame.documentId] }
        : { tabId, frameIds: [frame.frameId] };
      await callApi(api.scripting, "executeScript", { target, files: ["content/content-script.js"] });
    }));
  }

  async function resolveFrameAccess(sender) {
    const topUrl = sender?.tab?.url;
    const frameUrl = sender?.url ?? (sender?.frameId === 0 ? topUrl : null);
    const settings = await resolveSettings();
    if (!isUrlAllowed(topUrl, settings.allowedSites) || !await hasSitePermission(topUrl)) {
      return { ok: true, allowed: false };
    }
    const frameOrigin = httpOrigin(frameUrl);
    const sameOrigin = frameOrigin !== null && frameOrigin === httpOrigin(topUrl);
    const embedded = sender?.frameId > 0 && frameOrigin !== null && await embeddedAccessEnabled(settings);
    return {
      ok: true,
      allowed: (sameOrigin || isUrlAllowed(frameUrl, settings.allowedSites) || embedded) && await hasSitePermission(frameUrl)
    };
  }
  async function getActiveTabState() {
    const activeTab = await getActiveTab();
    if (!activeTab) {
      return {
        ok: false,
        error: t("errorNoActiveTab")
      };
    }

    const settings = await resolveSettings();
    const allowed = isUrlAllowed(activeTab.url, settings.allowedSites) && await hasSitePermission(activeTab.url);

    return {
      ok: true,
      tabId: activeTab.id,
      url: activeTab.url,
      allowed,
      settings
    };
  }

  async function collectFrameIds(tabId) {
    try {
      const frames = await webNavigationGetAllFrames({ tabId });
      if (!frames || frames.length === 0) {
        return [0];
      }
      const ids = frames
        .map((frame) => frame.frameId)
        .filter((frameId) => Number.isInteger(frameId));
      ids.sort((a, b) => a - b);
      if (!ids.includes(0)) {
        ids.unshift(0);
      }
      return Array.from(new Set(ids));
    } catch (_error) {
      return [0];
    }
  }

  async function collectFrameResponses(tabId, message) {
    const frameIds = await collectFrameIds(tabId);
    return Promise.all(frameIds.map(async (frameId) => {
      let timer;
      try {
        const reply = await Promise.race([
          tabsSendMessage(tabId, message, { frameId }),
          new Promise((resolve) => { timer = setTimeout(resolve, 750); })
        ]);
        return { frameId, response: reply };
      } catch (_error) {
        return { frameId };
      } finally {
        clearTimeout(timer);
      }
    }));
  }

  async function pingActiveTab() {
    const state = await getActiveTabState();
    if (!state.ok) {
      return state;
    }
    if (!state.allowed) {
      return {
        ok: true,
        allowed: false,
        hasVideo: false
      };
    }

    await ensureEmbeddedPlayers(state.tabId, state.settings).catch(() => {});
    const responses = await collectFrameResponses(state.tabId, { type: "ANISKIPPER_PING" });
    const successful = responses.filter((entry) => entry.response?.ok);

    if (successful.length === 0) {
      return {
        ok: false,
        needsReload: true,
        error: t("errorNoContentScripts")
      };
    }

    const hasVideo = successful.some((entry) => Boolean(entry.response.hasVideo));
    return {
      ok: true,
      allowed: true,
      hasVideo
    };
  }

  async function sendSkipToActiveTab(customSeconds) {
    const state = await getActiveTabState();
    if (!state.ok) {
      return state;
    }
    if (!state.allowed) {
      return {
        ok: false,
        error: t("errorPageNotAllowedAddFirst")
      };
    }

    await ensureEmbeddedPlayers(state.tabId, state.settings).catch(() => {});
    const seconds = clampSkipSeconds(customSeconds ?? state.settings.skipSeconds);
    const responses = await collectFrameResponses(state.tabId, { type: "ANISKIPPER_PING", seconds });
    const candidates = responses.filter(({ response }) =>
      response?.ok && response.siteAllowed && Number.isFinite(response.playerScore) && response.playerScore > 0
    );
    candidates.sort((a, b) => b.response.playerScore - a.response.playerScore || a.frameId - b.frameId);
    const best = candidates[0];
    if (!best) {
      return { ok: false, error: t("errorNoMatchingPlayer") };
    }

    // A skip mutates playback. Send it to one frame only, even if its acknowledgement is lost.
    const reply = await tabsSendMessage(state.tabId, { type: "ANISKIPPER_SKIP", seconds }, { frameId: best.frameId });
    return reply?.ok && Number.isFinite(reply.skippedSeconds) && reply.skippedSeconds > 0
      ? { ok: true, skippedSeconds: reply.skippedSeconds }
      : { ok: false, error: reply?.error || t("errorNoMatchingPlayer") };
  }

  function notifyTopNavigation({ tabId, frameId }) {
    if (frameId === 0) {
      tabsSendMessage(tabId, { type: "ANISKIPPER_REFRESH_PERMISSION" }).catch(() => {});
    }
  }

  function refreshEmbeddedAfterNavigation({ tabId, frameId }) {
    if (!Number.isInteger(tabId) || !Number.isInteger(frameId)) return;
    void resolveSettings().then((settings) =>
      ensureEmbeddedPlayers(tabId, settings, frameId === 0 ? undefined : frameId)
    ).catch(() => {});
  }

  api.webNavigation?.onDOMContentLoaded?.addListener(refreshEmbeddedAfterNavigation);
  api.webNavigation?.onHistoryStateUpdated?.addListener((details) => {
    notifyTopNavigation(details);
    if (details.frameId === 0) refreshEmbeddedAfterNavigation(details);
  });

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== "object") {
      return;
    }

    if (sender?.tab && message.type !== "ANISKIPPER_IS_SITE_ALLOWED") return;

    let request;
    switch (message.type) {
      case "ANISKIPPER_SKIP_ACTIVE_TAB":
        request = sendSkipToActiveTab(message.seconds);
        break;
      case "ANISKIPPER_GET_ACTIVE_TAB_STATUS":
        request = getActiveTabState().then((state) => {
          if (!state.ok) {
            return state;
          }
          const { tabId, url, allowed } = state;
          return { ok: true, tabId, url, allowed };
        });
        break;
      case "ANISKIPPER_PING_ACTIVE_TAB":
        request = pingActiveTab();
        break;
      case "ANISKIPPER_IS_SITE_ALLOWED":
        request = resolveFrameAccess(sender);
        break;
      default:
        return;
    }
    request.then(sendResponse, () => sendResponse({ ok: false, error: t("errorFrameCommunicationFailed") }));
    return true;
  });
})();
