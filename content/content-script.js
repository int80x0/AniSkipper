(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.runtime) {
    return;
  }

  // The navigation listener and popup can target the same document.
  const instanceKey = Symbol.for("aniskipper.contentScript");
  if (globalThis[instanceKey]) return;
  globalThis[instanceKey] = true;

  const STORAGE_KEYS = {
    skipSeconds: "aniskipper.skipSeconds",
    hotkey: "aniskipper.hotkey",
    allowedSites: "aniskipper.allowedSites",
    embeddedPlayers: "aniskipper.embeddedPlayers",
    overlaySide: "aniskipper.overlaySide"
  };
  const DEFAULT_SKIP_SECONDS = 90;
  const MIN_SKIP_SECONDS = 5;
  const MAX_SKIP_SECONDS = 600;
  const CONTROL_ACTIVE_MS = 1700;
  const DEFAULT_HOTKEY = "Alt+Shift+KeyS";
  const DEFAULT_OVERLAY_SIDE = "left";

  let skipSeconds = DEFAULT_SKIP_SECONDS;
  let hotkey = parseHotkey(DEFAULT_HOTKEY);
  let allowedSites = [];
  let overlaySide = DEFAULT_OVERLAY_SIDE;
  let siteAllowed = false;
  let scanScheduled = false;
  let activeVideo = null;
  let controlVisibleUntil = 0;
  let visibilityTimer = null;
  let noticeTimer = null;
  let isControlHovered = false;

  const trackedVideos = new WeakSet();
  let control = null;
  let observer = null;
  let permissionGeneration = 0;

  function t(key, substitutions) {
    const message =
      typeof api.i18n?.getMessage === "function" ? api.i18n.getMessage(key, substitutions) : "";
    return message || key;
  }

  function clampSkipSeconds(value) {
    const parsed = value === null || (typeof value === "string" && !value.trim()) ? NaN : Number(value);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_SKIP_SECONDS;
    }
    return Math.min(MAX_SKIP_SECONDS, Math.max(MIN_SKIP_SECONDS, Math.round(parsed)));
  }

  function formatMmSs(totalSeconds) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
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

  function isCurrentUrlAllowed() {
    if (allowedSites.length === 0) {
      return false;
    }

    let pageUrl;
    try {
      pageUrl = new URL(window.location.href);
    } catch (_error) {
      return false;
    }

    if (pageUrl.protocol !== "http:" && pageUrl.protocol !== "https:") {
      return false;
    }

    const pageOrigin = pageUrl.origin;
    const pagePath = normalizePath(pageUrl.pathname);

    for (const rule of allowedSites) {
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

  function runtimeSendMessage(message) {
    return callApi(api.runtime, "sendMessage", message);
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

  function normalizeOverlaySide(value) {
    return ["left", "right", "top-left", "top-right"].includes(value) ? value : DEFAULT_OVERLAY_SIDE;
  }

  function serializeHotkey(value) {
    const parts = [];
    if (value.ctrl) {
      parts.push("Ctrl");
    }
    if (value.alt) {
      parts.push("Alt");
    }
    if (value.shift) {
      parts.push("Shift");
    }
    if (value.meta) {
      parts.push("Meta");
    }
    parts.push(value.code);
    return parts.join("+");
  }

  function eventMatchesHotkey(event) {
    return (
      event.code === hotkey.code &&
      Boolean(event.ctrlKey) === hotkey.ctrl &&
      Boolean(event.altKey) === hotkey.alt &&
      Boolean(event.shiftKey) === hotkey.shift &&
      Boolean(event.metaKey) === hotkey.meta
    );
  }

  function isEditableTarget(target) {
    if (!(target instanceof Element)) {
      return false;
    }
    if (target.matches("input, textarea, select")) {
      return true;
    }
    return target.isContentEditable === true;
  }

  function isPointInsideVideo(video, x, y) {
    if (!video || typeof x !== "number" || typeof y !== "number") {
      return false;
    }
    const rect = video.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function findVideos() {
    return Array.from(document.querySelectorAll("video"));
  }

  function isVisible(video) {
    const rect = video.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) {
      return false;
    }

    const style = window.getComputedStyle(video);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }

    return (
      rect.bottom > 0 &&
      rect.top < window.innerHeight &&
      rect.right > 0 &&
      rect.left < window.innerWidth
    );
  }

  function scoreVideo(video) {
    const rect = video.getBoundingClientRect();
    const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    // Prefer a playing video, then the rendered area inside this frame.
    return (!video.paused && !video.ended ? 1 : 0) + Math.min(width * height, 1_000_000_000) / 2_000_000_000;
  }

  function seekTarget(video, seconds) {
    const currentTime = video.currentTime;
    if (!Number.isFinite(currentTime) || !video.readyState || video.ended) {
      return null;
    }

    const requested = currentTime + clampSkipSeconds(seconds);
    const durationLimit = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.25) : Infinity;
    let target = Math.min(requested, durationLimit);
    const ranges = video.seekable;
    if (ranges?.length) {
      target = -Infinity;
      for (let i = 0; i < ranges.length; i += 1) {
        const end = Math.min(requested, durationLimit, ranges.end(i));
        if (end >= ranges.start(i)) {
          target = Math.max(target, end);
        }
      }
    } else if (!Number.isFinite(video.duration)) {
      return null;
    }

    return target > currentTime + 0.05 ? target : null;
  }

  function pickPrimaryVideo(seconds = skipSeconds) {
    let best = null;
    for (const video of findVideos()) {
      if (!isVisible(video) || seekTarget(video, seconds) === null) {
        continue;
      }
      const score = scoreVideo(video);
      if (!best || score > best.score) {
        best = { video, score };
      }
    }
    return best;
  }

  function skipVideo(video, seconds) {
    const target = seekTarget(video, seconds);
    if (target === null) {
      return 0;
    }

    const before = video.currentTime;
    try {
      video.currentTime = target;
      return Math.max(0, video.currentTime - before);
    } catch (_error) {
      return 0;
    }
  }

  function handleVideoActivity(video, visibleMs = CONTROL_ACTIVE_MS) {
    if (!video || !activeVideo || !siteAllowed) {
      return;
    }
    if (video !== activeVideo) {
      queueScan();
      return;
    }
    showControlFor(visibleMs);
  }

  function ensureVideoListeners(video) {
    if (trackedVideos.has(video)) {
      return;
    }
    trackedVideos.add(video);

    video.addEventListener("loadedmetadata", queueScan, { passive: true });
    video.addEventListener(
      "playing",
      () => {
        queueScan();
        handleVideoActivity(video, 1200);
      },
      { passive: true }
    );
    video.addEventListener("pause", queueScan, { passive: true });
    video.addEventListener("emptied", queueScan, { passive: true });
    video.addEventListener(
      "mousemove",
      () => {
        handleVideoActivity(video);
      },
      { passive: true }
    );
    video.addEventListener(
      "pointerdown",
      () => {
        handleVideoActivity(video, 2200);
      },
      { passive: true }
    );
    video.addEventListener(
      "touchstart",
      () => {
        handleVideoActivity(video, 2500);
      },
      { passive: true }
    );
    video.addEventListener(
      "mouseleave",
      () => {
        if (video === activeVideo && !isControlHovered) {
          hideControlSoon(120);
        }
      },
      { passive: true }
    );
  }

  async function skipPrimaryVideo(customSeconds, overlayVideo = null) {
    const allowed = await refreshPermissionState();
    if (!allowed) {
      return { ok: false, error: t("errorSiteNotEnabled") };
    }

    const seconds = clampSkipSeconds(customSeconds ?? skipSeconds);
    const selected = overlayVideo
      ? (overlayVideo.isConnected && isVisible(overlayVideo) ? { video: overlayVideo } : null)
      : pickPrimaryVideo(seconds);
    if (!selected) {
      showNotice(t("noticeNoVideoPlayer"));
      return { ok: false, error: t("errorNoMatchingPlayer") };
    }

    const skippedSeconds = skipVideo(selected.video, seconds);
    if (!skippedSeconds) {
      showNotice(t("noticeSkipNotPossible"));
      return { ok: false, error: t("noticeSkipNotPossible") };
    }

    showNotice(t("noticeOpeningSkipped", formatMmSs(Math.max(1, Math.round(skippedSeconds)))));
    handleVideoActivity(selected.video, 2100);
    return { ok: true, skippedSeconds };
  }

  function buildControl() {
    const root = document.createElement("div");
    const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
    root.id = "aniskipper-floating-control";
    root.style.cssText = [
      "position:fixed",
      "z-index:2147483647",
      "display:none",
      "opacity:0",
      "transform:translateY(6px)",
      reducedMotion ? "transition:none" : "transition:opacity 140ms ease,transform 140ms ease",
      "pointer-events:none",
      "user-select:none",
      "font-family:Inter,Segoe UI,system-ui,-apple-system,sans-serif"
    ].join(";");

    const panel = document.createElement("div");
    panel.style.cssText = [
      "display:flex",
      "flex-direction:column",
      "align-items:stretch",
      "gap:4px",
      "padding:7px",
      "border:1px solid rgba(87,71,108,0.95)",
      "border-radius:12px",
      "background:rgba(21,20,28,0.96)",
      "backdrop-filter:blur(5px)",
      "box-shadow:0 10px 28px rgba(0,0,0,0.45)"
    ].join(";");

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = t("overlaySkip", formatMmSs(skipSeconds));
    button.style.cssText = [
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "height:30px",
      "width:100%",
      "padding:0 11px",
      "border:1px solid #302c3c",
      "border-radius:8px",
      "background:#1c1a25",
      "color:#f7f5fb",
      "font-family:inherit",
      "font-size:12px",
      "line-height:1",
      "font-weight:600",
      "cursor:pointer",
      "outline-offset:2px",
      "pointer-events:auto"
    ].join(";");
    button.addEventListener("mouseenter", () => { button.style.background = "#292438"; });
    button.addEventListener("mouseleave", () => { button.style.background = "#1c1a25"; });
    button.addEventListener("focus", () => {
      button.style.outline = "2px solid #eee2ff";
      applyControlVisibility();
    });
    button.addEventListener("blur", () => {
      button.style.outline = "";
      applyControlVisibility();
    });
    button.addEventListener("click", (event) => {
      if (event.isTrusted && activeVideo) {
        void skipPrimaryVideo(skipSeconds, activeVideo).catch(() => {});
      }
    });

    const hint = document.createElement("div");
    hint.textContent = t("labelHotkey");
    hint.style.cssText = [
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "width:100%",
      "min-height:18px",
      "padding:2px 7px",
      "border:1px solid #473b57",
      "border-radius:999px",
      "background:#292438",
      "color:#eee2ff",
      "font-size:10px",
      "font-weight:500",
      "line-height:1.4",
      "text-align:center"
    ].join(";");

    panel.appendChild(button);
    panel.appendChild(hint);
    root.appendChild(panel);

    root.addEventListener("mouseenter", () => {
      isControlHovered = true;
      showControlFor(5000);
    });
    root.addEventListener("mouseleave", () => {
      isControlHovered = false;
      hideControlSoon(80);
    });

    return { root, button, hint };
  }

  function clearVisibilityTimer() {
    if (!visibilityTimer) {
      return;
    }
    clearTimeout(visibilityTimer);
    visibilityTimer = null;
  }

  function scheduleVisibilityTimer() {
    clearVisibilityTimer();
    const remaining = controlVisibleUntil - Date.now();
    if (remaining <= 0) {
      applyControlVisibility();
      return;
    }
    visibilityTimer = setTimeout(() => {
      visibilityTimer = null;
      applyControlVisibility();
    }, remaining + 24);
  }

  function showControlFor(durationMs = CONTROL_ACTIVE_MS) {
    if (!siteAllowed) {
      return;
    }
    const safeDuration = Math.max(150, Number(durationMs) || CONTROL_ACTIVE_MS);
    controlVisibleUntil = Date.now() + safeDuration;
    applyControlVisibility();
    scheduleVisibilityTimer();
  }

  function hideControlSoon(delayMs = 0) {
    clearVisibilityTimer();
    visibilityTimer = setTimeout(() => {
      visibilityTimer = null;
      controlVisibleUntil = 0;
      applyControlVisibility();
    }, Math.max(0, Number(delayMs) || 0));
  }

  function ensureControlParent(video) {
    const fullscreenElement = document.fullscreenElement;
    const inFullscreen =
      fullscreenElement instanceof Element &&
      video &&
      fullscreenElement.contains(video);

    const nextParent = inFullscreen ? fullscreenElement : document.documentElement;
    if (control.root.parentElement !== nextParent) {
      nextParent.appendChild(control.root);
    }
  }

  function updateControlPosition(video) {
    if (!video) {
      return;
    }

    ensureControlParent(video);
    const buttonLabel = t("overlaySkip", formatMmSs(skipSeconds));
    if (control.button.textContent !== buttonLabel) {
      control.button.textContent = buttonLabel;
    }
    const hotkeyLabel = serializeHotkey(hotkey).replace("+Key", "+");
    if (!noticeTimer && control.hint.textContent !== hotkeyLabel) {
      control.hint.textContent = hotkeyLabel;
    }

    const fullscreenElement = document.fullscreenElement;
    const inFullscreen =
      fullscreenElement instanceof Element &&
      fullscreenElement.contains(video);

    const topAligned = overlaySide.startsWith("top-");
    const rightAligned = overlaySide.endsWith("right");
    if (inFullscreen) {
      if (rightAligned) {
        control.root.style.left = "auto";
        control.root.style.right = "18px";
      } else {
        control.root.style.left = "18px";
        control.root.style.right = "auto";
      }
      control.root.style.top = topAligned ? "18px" : "auto";
      control.root.style.bottom = topAligned ? "auto" : "98px";
      return;
    }

    const rect = video.getBoundingClientRect();
    const controlWidth = control.root.offsetWidth > 0 ? control.root.offsetWidth : 118;
    const controlHeight = control.root.offsetHeight > 0 ? control.root.offsetHeight : 64;
    const xBase = rightAligned ? rect.right - controlWidth - 14 : rect.left + 14;
    const yBase = topAligned ? rect.top + 14 : rect.bottom - controlHeight - 84;
    const x = Math.max(8, Math.min(window.innerWidth - controlWidth - 8, xBase));
    const y = Math.max(
      8,
      Math.min(window.innerHeight - controlHeight - 8, yBase)
    );

    control.root.style.right = "auto";
    control.root.style.bottom = "auto";
    control.root.style.left = `${Math.round(x)}px`;
    control.root.style.top = `${Math.round(y)}px`;
  }

  function applyControlVisibility() {
    if (!control) {
      return;
    }
    const hasActiveVisibleVideo = Boolean(siteAllowed && activeVideo && isVisible(activeVideo));
    if (!hasActiveVisibleVideo) {
      control.root.style.display = "none";
      control.root.style.opacity = "0";
      control.root.style.transform = "translateY(6px)";
      control.root.style.pointerEvents = "none";
      control.button.tabIndex = -1;
      return;
    }

    control.root.style.display = "block";
    const shouldShow = isControlHovered || document.activeElement === control.button || Date.now() < controlVisibleUntil;
    control.root.style.opacity = shouldShow ? "1" : "0";
    control.root.style.transform = shouldShow ? "translateY(0)" : "translateY(6px)";
    control.root.style.pointerEvents = shouldShow ? "auto" : "none";
    control.button.tabIndex = shouldShow ? 0 : -1;
    control.button.style.pointerEvents = shouldShow ? "auto" : "none";
  }

  function showNotice(text) {
    if (!control) {
      return;
    }
    control.hint.textContent = text;
    showControlFor(2200);
    if (noticeTimer) {
      clearTimeout(noticeTimer);
    }
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      control.hint.textContent = serializeHotkey(hotkey).replace("+Key", "+");
    }, 1900);
  }

  function applyPermissionState(nextAllowed) {
    if (siteAllowed === nextAllowed) {
      return;
    }
    siteAllowed = nextAllowed;
    if (siteAllowed) {
      observer ??= new MutationObserver(queueScan);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      queueScan();
    } else {
      observer?.disconnect();
      activeVideo = null;
      controlVisibleUntil = 0;
      isControlHovered = false;
      clearVisibilityTimer();
      clearTimeout(noticeTimer);
      noticeTimer = null;
      control?.root.remove();
      applyControlVisibility();
    }
  }

  async function refreshPermissionState() {
    const generation = permissionGeneration;
    let allowed = false;
    try {
      const response = await runtimeSendMessage({ type: "ANISKIPPER_IS_SITE_ALLOWED" });
      allowed = response?.ok === true && response.allowed === true;
      // Verify the exact current route synchronously in the top-level document.
      if (allowed && window === window.top) {
        allowed = isCurrentUrlAllowed();
      }
    } catch (_error) {
      // Never use an embedded frame URL as the top-level allowlist authority.
    }
    if (generation !== permissionGeneration) {
      return false;
    }
    applyPermissionState(allowed);
    return allowed;
  }

  function invalidatePermission() {
    permissionGeneration += 1;
    applyPermissionState(false);
    return refreshPermissionState();
  }

  function refreshControl() {
    if (!siteAllowed) {
      return;
    }

    findVideos().forEach(ensureVideoListeners);
    const primaryVideo = pickPrimaryVideo()?.video;
    if (!primaryVideo) {
      activeVideo = null;
      controlVisibleUntil = 0;
      applyControlVisibility();
      return;
    }

    control ??= buildControl();
    activeVideo = primaryVideo;
    updateControlPosition(primaryVideo);
    applyControlVisibility();
  }

  function queueScan() {
    if (!siteAllowed || scanScheduled) {
      return;
    }
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      refreshControl();
    });
  }

  async function storageGet(keys) {
    return (await callApi(api.storage.local, "get", keys)) ?? {};
  }

  async function loadSettings() {
    const values = await storageGet([
      STORAGE_KEYS.skipSeconds,
      STORAGE_KEYS.hotkey,
      STORAGE_KEYS.allowedSites,
      STORAGE_KEYS.overlaySide
    ]);
    skipSeconds = clampSkipSeconds(values[STORAGE_KEYS.skipSeconds]);
    hotkey = parseHotkey(values[STORAGE_KEYS.hotkey] || DEFAULT_HOTKEY);
    allowedSites = dedupeSiteRules(values[STORAGE_KEYS.allowedSites]);
    overlaySide = normalizeOverlaySide(values[STORAGE_KEYS.overlaySide]);
    await refreshPermissionState();
  }

  function applySettingsFromMessage(message) {
    if (message.skipSeconds !== undefined) {
      skipSeconds = clampSkipSeconds(message.skipSeconds);
    }
    if (typeof message.hotkey === "string") {
      hotkey = parseHotkey(message.hotkey);
    }
    if (Array.isArray(message.allowedSites)) {
      allowedSites = dedupeSiteRules(message.allowedSites);
    }
    if (message.overlaySide !== undefined) {
      overlaySide = normalizeOverlaySide(message.overlaySide);
    }
    void invalidatePermission();
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (!message || typeof message !== "object") {
      return;
    }

    let request;
    switch (message.type) {
      case "ANISKIPPER_SKIP":
        request = skipPrimaryVideo(message.seconds);
        break;
      case "ANISKIPPER_UPDATE_SETTINGS":
        applySettingsFromMessage(message);
        sendResponse({ ok: true });
        return;
      case "ANISKIPPER_REFRESH_PERMISSION":
      case "ANISKIPPER_INVALIDATE_PERMISSION":
        request = invalidatePermission().then(() => ({ ok: true }));
        break;
      case "ANISKIPPER_PING":
        request = refreshPermissionState().then((allowed) => {
          const player = allowed && pickPrimaryVideo(clampSkipSeconds(message.seconds ?? skipSeconds));
          return { ok: true, hasVideo: Boolean(player), playerScore: player ? player.score : 0, siteAllowed: allowed };
        });
        break;
      default:
        return;
    }
    request.then(sendResponse, () => sendResponse({ ok: false, error: t("errorNoMatchingPlayer") }));
    return true;
  }

  function onKeyDown(event) {
    if (!siteAllowed || !event.isTrusted || event.defaultPrevented || event.repeat || event.isComposing || !eventMatchesHotkey(event)) {
      return;
    }
    if (isEditableTarget(event.composedPath?.()[0] ?? event.target) || !pickPrimaryVideo()) {
      return;
    }

    // In a same-document navigation the background event can still be queued.
    if (window === window.top && !isCurrentUrlAllowed()) {
      void invalidatePermission();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void skipPrimaryVideo(skipSeconds).catch(() => {});
  }

  function onDocumentMouseMove(event) {
    if (!siteAllowed || !activeVideo) {
      return;
    }
    if (isPointInsideVideo(activeVideo, event.clientX, event.clientY)) {
      showControlFor();
    }
  }

  function onDocumentTouchStart(event) {
    if (!siteAllowed || !activeVideo || !event.touches || event.touches.length === 0) {
      return;
    }
    const touch = event.touches[0];
    if (isPointInsideVideo(activeVideo, touch.clientX, touch.clientY)) {
      showControlFor(2400);
    }
  }

  async function start() {
    await loadSettings();
    queueScan();

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousemove", onDocumentMouseMove, { passive: true });
    document.addEventListener("touchstart", onDocumentTouchStart, {
      passive: true,
      capture: true
    });
    document.addEventListener("fullscreenchange", () => {
      queueScan();
      if (activeVideo) {
        showControlFor(1300);
      }
    });
    document.addEventListener("scroll", queueScan, true);
    window.addEventListener("resize", queueScan, { passive: true });
    window.addEventListener("blur", () => {
      hideControlSoon(0);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        hideControlSoon(0);
      }
    });

    if (api.runtime?.onMessage?.addListener) {
      api.runtime.onMessage.addListener(onRuntimeMessage);
    }

    if (api.storage?.onChanged?.addListener) {
      api.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") {
          return;
        }
        let changed = false;
        if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.skipSeconds)) {
          skipSeconds = clampSkipSeconds(changes[STORAGE_KEYS.skipSeconds].newValue);
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.hotkey)) {
          hotkey = parseHotkey(changes[STORAGE_KEYS.hotkey].newValue || DEFAULT_HOTKEY);
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.allowedSites)) {
          allowedSites = dedupeSiteRules(changes[STORAGE_KEYS.allowedSites].newValue);
          void invalidatePermission();
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.embeddedPlayers)) {
          void invalidatePermission();
        }
        if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.overlaySide)) {
          overlaySide = normalizeOverlaySide(changes[STORAGE_KEYS.overlaySide].newValue);
          changed = true;
        }
        if (changed && !Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.allowedSites)) {
          queueScan();
        }
      });
    }
  }

  return start().catch(() => {});
})();
