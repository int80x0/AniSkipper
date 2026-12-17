(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.runtime) {
    return;
  }

  const STORAGE_KEYS = {
    skipSeconds: "aniskipper.skipSeconds",
    hotkey: "aniskipper.hotkey",
    allowedSites: "aniskipper.allowedSites",
    overlaySide: "aniskipper.overlaySide"
  };
  const DEFAULT_SKIP_SECONDS = 90;
  const MIN_SKIP_SECONDS = 5;
  const MAX_SKIP_SECONDS = 600;
  const DEFAULT_HOTKEY = "Alt+Shift+KeyS";
  const DEFAULT_OVERLAY_SIDE = "left";

  const statusEl = document.getElementById("status");
  const skipSecondsEl = document.getElementById("skipSeconds");
  const overlaySideEl = document.getElementById("overlaySide");
  const skipNowEl = document.getElementById("skipNow");
  const hotkeyDisplayEl = document.getElementById("hotkeyDisplay");
  const captureHotkeyEl = document.getElementById("captureHotkey");
  const resetHotkeyEl = document.getElementById("resetHotkey");
  const siteInputEl = document.getElementById("siteInput");
  const addSiteManualEl = document.getElementById("addSiteManual");
  const addCurrentSiteEl = document.getElementById("addCurrentSite");
  const siteListEl = document.getElementById("siteList");

  let allowedSites = [];
  let activeTab = null;
  let isCapturingHotkey = false;
  let siteChangePending = false;
  let currentHotkey = parseHotkey(DEFAULT_HOTKEY);

  function detectLanguage() {
    const uiLanguage =
      (typeof api.i18n?.getUILanguage === "function" && api.i18n.getUILanguage()) ||
      globalThis.navigator?.language ||
      "en";
    const normalized = String(uiLanguage).toLowerCase();
    return normalized.startsWith("de") ? "de" : "en";
  }

  function t(key, substitutions) {
    const message =
      typeof api.i18n?.getMessage === "function" ? api.i18n.getMessage(key, substitutions) : "";
    return message || key;
  }

  function localizeStaticText() {
    document.documentElement.lang = detectLanguage();

    for (const element of document.querySelectorAll("[data-i18n]")) {
      const key = element.getAttribute("data-i18n");
      if (!key) {
        continue;
      }
      element.textContent = t(key);
    }

    for (const element of document.querySelectorAll("[data-i18n-placeholder]")) {
      const key = element.getAttribute("data-i18n-placeholder");
      if (!key) {
        continue;
      }
      element.setAttribute("placeholder", t(key));
    }

    for (const element of document.querySelectorAll("[data-i18n-alt]")) {
      const key = element.getAttribute("data-i18n-alt");
      if (!key) {
        continue;
      }
      element.setAttribute("alt", t(key));
    }
  }

  function normalizeOverlaySide(value) {
    if (value === "right") {
      return "right";
    }
    return DEFAULT_OVERLAY_SIDE;
  }

  function clampSkipSeconds(value) {
    const parsed = value === null || (typeof value === "string" && !value.trim()) ? NaN : Number(value);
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
    if (!trimmed || /[\s\\]/.test(trimmed)) {
      return null;
    }

    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

    let url;
    try {
      url = new URL(candidate);
    } catch (_error) {
      return null;
    }

    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.hostname.includes("*")) {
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

  function parseHotkey(rawValue) {
    if (typeof rawValue !== "string") {
      return parseHotkey(DEFAULT_HOTKEY);
    }

    const tokens = rawValue
      .split("+")
      .map((entry) => entry.trim())
      .filter(Boolean);

    const nextHotkey = {
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
      code: ""
    };

    for (const token of tokens) {
      const lowerToken = token.toLowerCase();
      if (lowerToken === "ctrl" || lowerToken === "control") {
        nextHotkey.ctrl = true;
        continue;
      }
      if (lowerToken === "alt") {
        nextHotkey.alt = true;
        continue;
      }
      if (lowerToken === "shift") {
        nextHotkey.shift = true;
        continue;
      }
      if (lowerToken === "meta" || lowerToken === "cmd" || lowerToken === "command") {
        nextHotkey.meta = true;
        continue;
      }
      nextHotkey.code = token;
    }

    if (!nextHotkey.code || !/^([A-Za-z0-9_]+)$/.test(nextHotkey.code)) {
      return parseHotkey(DEFAULT_HOTKEY);
    }
    if (!nextHotkey.ctrl && !nextHotkey.alt && !nextHotkey.shift && !nextHotkey.meta) {
      return parseHotkey(DEFAULT_HOTKEY);
    }

    return nextHotkey;
  }

  function serializeHotkey(hotkey) {
    const parts = [];
    if (hotkey.ctrl) {
      parts.push("Ctrl");
    }
    if (hotkey.alt) {
      parts.push("Alt");
    }
    if (hotkey.shift) {
      parts.push("Shift");
    }
    if (hotkey.meta) {
      parts.push("Meta");
    }
    parts.push(hotkey.code);
    return parts.join("+");
  }

  function codeToLabel(code) {
    if (!code) {
      return "";
    }
    if (code.startsWith("Key") && code.length === 4) {
      return code.slice(3);
    }
    if (code.startsWith("Digit") && code.length === 6) {
      return code.slice(5);
    }
    if (code.startsWith("Numpad")) {
      return code.replace("Numpad", "Num");
    }
    if (code.startsWith("Arrow")) {
      return code.replace("Arrow", "");
    }
    return code;
  }

  function formatHotkeyForUi(hotkey) {
    const parts = [];
    if (hotkey.ctrl) {
      parts.push("Ctrl");
    }
    if (hotkey.alt) {
      parts.push("Alt");
    }
    if (hotkey.shift) {
      parts.push("Shift");
    }
    if (hotkey.meta) {
      parts.push("Meta");
    }
    parts.push(codeToLabel(hotkey.code));
    return parts.join("+");
  }

  function buildHotkeyFromEvent(event) {
    const code = event.code || "";
    if (
      !code ||
      code.startsWith("Shift") ||
      code.startsWith("Control") ||
      code.startsWith("Alt") ||
      code.startsWith("Meta")
    ) {
      return null;
    }

    const hotkey = {
      ctrl: Boolean(event.ctrlKey),
      alt: Boolean(event.altKey),
      shift: Boolean(event.shiftKey),
      meta: Boolean(event.metaKey),
      code
    };

    if (!hotkey.ctrl && !hotkey.alt && !hotkey.shift && !hotkey.meta) {
      return null;
    }
    return hotkey;
  }

  function setStatus(text, type = "neutral") {
    statusEl.textContent = text;
    if (type === "ok") {
      statusEl.style.color = "#86efac";
      return;
    }
    if (type === "error") {
      statusEl.style.color = "#fca5a5";
      return;
    }
    statusEl.style.color = "#cbd5e1";
  }

  function renderHotkey() {
    hotkeyDisplayEl.value = formatHotkeyForUi(currentHotkey);
  }

  function updateCaptureButtonLabel() {
    captureHotkeyEl.textContent = isCapturingHotkey ? t("buttonCapturePressKeys") : t("buttonChange");
  }

  function renderAllowedSites() {
    siteListEl.replaceChildren();

    if (allowedSites.length === 0) {
      const empty = document.createElement("li");
      empty.className = "site-item";
      empty.textContent = t("sitesEmpty");
      siteListEl.appendChild(empty);
      return;
    }

    for (const siteRule of allowedSites) {
      const item = document.createElement("li");
      item.className = "site-item";

      const code = document.createElement("code");
      code.textContent = siteRule;

      const removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "remove-site";
      removeButton.textContent = "×";
      removeButton.title = t("buttonRemoveSite");
      removeButton.setAttribute("aria-label", t("buttonRemoveSiteNamed", siteRule));
      removeButton.addEventListener("click", () => { void removeSiteRule(siteRule); });

      item.appendChild(code);
      item.appendChild(removeButton);
      checkSiteGrant(siteRule, item, removeButton);
      siteListEl.appendChild(item);
    }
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

  function storageSet(values) {
    return callApi(api.storage.local, "set", values);
  }

  function runtimeSendMessage(message) {
    return callApi(api.runtime, "sendMessage", message);
  }

  async function getActiveTabStatus() {
    try {
      const response = await runtimeSendMessage({
        type: "ANISKIPPER_GET_ACTIVE_TAB_STATUS"
      });
      if (!response || response.ok !== true) {
        return {
          ok: false,
          error: response?.error || t("statusNoActiveTab")
        };
      }
      return response;
    } catch (_error) {
      return {
        ok: false,
        error: t("statusActivePageReadError")
      };
    }
  }

  async function loadSettings() {
    const values = await storageGet([
      STORAGE_KEYS.skipSeconds,
      STORAGE_KEYS.hotkey,
      STORAGE_KEYS.allowedSites,
      STORAGE_KEYS.overlaySide
    ]);
    skipSecondsEl.value = String(clampSkipSeconds(values[STORAGE_KEYS.skipSeconds]));
    overlaySideEl.value = normalizeOverlaySide(values[STORAGE_KEYS.overlaySide]);
    currentHotkey = parseHotkey(values[STORAGE_KEYS.hotkey] || DEFAULT_HOTKEY);
    allowedSites = dedupeSiteRules(values[STORAGE_KEYS.allowedSites]);
    renderHotkey();
    renderAllowedSites();
  }

  async function refreshStatus() {
    const tabStatus = await getActiveTabStatus();
    if (!tabStatus.ok) {
      activeTab = null;
      addCurrentSiteEl.disabled = true;
      skipNowEl.disabled = true;
      setStatus(tabStatus.error || t("statusNoActiveTab"), "error");
      return;
    }

    activeTab = {
      id: tabStatus.tabId,
      url: tabStatus.url
    };
    addCurrentSiteEl.disabled = !canonicalizeSiteRule(activeTab.url, true);
    skipNowEl.disabled = true;

    if (!tabStatus.allowed) {
      setStatus(t("statusPageNotEnabled"), "neutral");
      return;
    }

    try {
      const ping = await runtimeSendMessage({ type: "ANISKIPPER_PING_ACTIVE_TAB" });
      if (!ping?.ok) {
        setStatus(ping?.error || t("statusReadFailed"), "error");
        return;
      }
      if (!ping.allowed) {
        setStatus(t("statusPageNotEnabled"), "neutral");
        return;
      }
      if (ping.hasVideo) {
        skipNowEl.disabled = false;
        setStatus(t("statusPlayerDetected"), "ok");
      } else {
        setStatus(t("statusNoPlayerDetected"), "neutral");
      }
    } catch (_error) {
      setStatus(t("statusReadFailed"), "error");
    }
  }

  async function persistSettings() {
    const nextSkipSeconds = clampSkipSeconds(skipSecondsEl.value);
    skipSecondsEl.value = String(nextSkipSeconds);

    await storageSet({
      [STORAGE_KEYS.skipSeconds]: nextSkipSeconds,
      [STORAGE_KEYS.hotkey]: serializeHotkey(currentHotkey),
      [STORAGE_KEYS.overlaySide]: normalizeOverlaySide(overlaySideEl.value)
    });
    await refreshStatus();
  }

  async function handleSkipNow() {
    skipNowEl.disabled = true;
    const nextSkipSeconds = clampSkipSeconds(skipSecondsEl.value);
    try {
      const response = await runtimeSendMessage({
        type: "ANISKIPPER_SKIP_ACTIVE_TAB",
        seconds: nextSkipSeconds
      });
      if (response?.ok && Number.isFinite(response.skippedSeconds)) {
        const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(response.skippedSeconds);
        setStatus(t("statusJumped", seconds), "ok");
      } else {
        setStatus(response?.error || t("statusSkipFailed"), "error");
      }
    } catch (_error) {
      setStatus(t("statusSkipFailed"), "error");
    } finally {
      setTimeout(() => {
        refreshStatus();
      }, 900);
    }
  }

  function originPattern(rule) {
    const url = new URL(rule);
    // Match patterns scope a host, not a port or path; the local rule still checks both.
    return url.protocol + "//" + url.hostname + "/*";
  }

  function checkSiteGrant(rule, item, before) {
    const origins = [originPattern(rule)];
    callApi(api.permissions, "contains", { origins }).then((granted) => {
      if (granted || !item.isConnected) {
        return;
      }
      const grantButton = document.createElement("button");
      grantButton.type = "button";
      grantButton.className = "grant-site";
      grantButton.textContent = t("buttonGrantSite");
      grantButton.setAttribute("aria-label", t("buttonGrantSiteNamed", rule));
      grantButton.addEventListener("click", () => { void addSiteRule(rule); });
      item.insertBefore(grantButton, before);
    }).catch(() => {});
  }

  async function syncSiteAccess() {
    const reply = await runtimeSendMessage({ type: "ANISKIPPER_SYNC_SITE_ACCESS" });
    return reply?.ok === true;
  }

  async function addSiteRule(siteRule, clearInput = false) {
    if (siteChangePending) {
      return;
    }
    siteChangePending = true;
    const origins = [originPattern(siteRule)];
    let previousGrant;
    let granted = false;
    let saved = false;
    try {
      // Both calls start while the click or Enter key is still a user gesture.
      const previouslyGranted = callApi(api.permissions, "contains", { origins }).catch(() => undefined);
      granted = await callApi(api.permissions, "request", { origins });
      if (!granted) {
        setStatus(t("statusSitePermissionDenied"), "error");
        return;
      }
      previousGrant = await previouslyGranted;
      const wasListed = allowedSites.includes(siteRule);
      if (!wasListed) {
        const nextRules = dedupeSiteRules([...allowedSites, siteRule]);
        await storageSet({ [STORAGE_KEYS.allowedSites]: nextRules });
        allowedSites = nextRules;
      }
      saved = true;
      if (clearInput) {
        siteInputEl.value = "";
      }
      renderAllowedSites();
      if (!(await syncSiteAccess())) {
        setStatus(t("statusSitePermissionSyncFailed"), "error");
      } else if (wasListed && previousGrant === true) {
        setStatus(t("statusSiteAlreadyEnabled"), "neutral");
      } else {
        setStatus(t("statusSiteEnabledReload"), "ok");
      }
    } catch (_error) {
      if (granted && !saved && previousGrant === false && !allowedSites.some((rule) => originPattern(rule) === origins[0])) {
        await callApi(api.permissions, "remove", { origins }).catch(() => {});
      }
      setStatus(t(saved ? "statusSitePermissionSyncFailed" : "statusSitePermissionFailed"), "error");
    } finally {
      siteChangePending = false;
    }
  }

  async function removeSiteRule(siteRule) {
    if (siteChangePending) {
      return;
    }
    siteChangePending = true;
    let saved = false;
    try {
      const nextRules = allowedSites.filter((entry) => entry !== siteRule);
      await storageSet({ [STORAGE_KEYS.allowedSites]: nextRules });
      allowedSites = nextRules;
      saved = true;
      renderAllowedSites();
      const pattern = originPattern(siteRule);
      const origins = [pattern];
      if (!nextRules.some((rule) => originPattern(rule) === pattern) &&
          await callApi(api.permissions, "contains", { origins }) &&
          !(await callApi(api.permissions, "remove", { origins }))) {
        setStatus(t("statusSitePermissionRemoveFailed"), "error");
        return;
      }
      if (!(await syncSiteAccess())) {
        setStatus(t("statusSitePermissionSyncFailed"), "error");
        return;
      }
      await refreshStatus();
      setStatus(t("statusSiteRemoved"), "ok");
    } catch (_error) {
      setStatus(t(saved ? "statusSitePermissionRemoveFailed" : "statusSettingsSaveFailed"), "error");
    } finally {
      siteChangePending = false;
    }
  }

  function handleAddManualSite() {
    const normalized = canonicalizeSiteRule(siteInputEl.value);
    if (!normalized) {
      setStatus(t("statusInvalidUrl"), "error");
      return;
    }
    void addSiteRule(normalized, true);
  }

  function handleAddCurrentSite() {
    if (!activeTab?.url) {
      setStatus(t("statusCurrentPageReadError"), "error");
      return;
    }
    const normalized = canonicalizeSiteRule(activeTab.url, true);
    if (!normalized) {
      setStatus(t("statusCannotEnablePage"), "error");
      return;
    }
    void addSiteRule(normalized);
  }

  function stopHotkeyCapture() {
    isCapturingHotkey = false;
    updateCaptureButtonLabel();
  }

  function startHotkeyCapture() {
    isCapturingHotkey = true;
    updateCaptureButtonLabel();
    setStatus(t("statusPressNewShortcut"), "neutral");
  }

  async function handleCaptureHotkeyClick() {
    if (isCapturingHotkey) {
      stopHotkeyCapture();
      setStatus(t("statusHotkeyCaptureCanceled"), "neutral");
      return;
    }
    startHotkeyCapture();
  }

  async function handleResetHotkey() {
    currentHotkey = parseHotkey(DEFAULT_HOTKEY);
    renderHotkey();
    await persistSettings();
    setStatus(t("statusHotkeyReset"), "ok");
  }

  async function handleWindowKeyDown(event) {
    if (!isCapturingHotkey) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    if (event.key === "Escape") {
      stopHotkeyCapture();
      setStatus(t("statusHotkeyCaptureCanceled"), "neutral");
      return;
    }

    const nextHotkey = buildHotkeyFromEvent(event);
    if (!nextHotkey) {
      setStatus(t("statusHotkeyNeedModifier"), "error");
      return;
    }

    currentHotkey = nextHotkey;
    renderHotkey();
    stopHotkeyCapture();
    await persistSettings();
    setStatus(t("statusHotkeySet", formatHotkeyForUi(currentHotkey)), "ok");
  }

  async function init() {
    localizeStaticText();
    updateCaptureButtonLabel();
    addCurrentSiteEl.disabled = true;
    skipNowEl.disabled = true;

    await loadSettings();
    await refreshStatus();

    const reportSaveError = () => setStatus(t("statusSettingsSaveFailed"), "error");
    const save = () => { void persistSettings().catch(reportSaveError); };
    skipSecondsEl.addEventListener("change", save);
    overlaySideEl.addEventListener("change", save);
    skipNowEl.addEventListener("click", handleSkipNow);

    addSiteManualEl.addEventListener("click", handleAddManualSite);
    addCurrentSiteEl.addEventListener("click", handleAddCurrentSite);
    siteInputEl.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") {
        return;
      }
      event.preventDefault();
      handleAddManualSite();
    });

    captureHotkeyEl.addEventListener("click", handleCaptureHotkeyClick);
    resetHotkeyEl.addEventListener("click", () => { void handleResetHotkey().catch(reportSaveError); });
    window.addEventListener("keydown", (event) => { void handleWindowKeyDown(event).catch(reportSaveError); }, true);
  }

  init().catch(() => setStatus(t("statusReadFailed"), "error"));
})();
