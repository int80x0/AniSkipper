
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const A = "https://watch.example/series";
const B = "https://player.example/episode";
const prefix = "aniskipper.";
const clone = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(setImmediate);

function evaluate(filename, values) {
  vm.runInNewContext(fs.readFileSync(path.join(root, filename), "utf8"), {
    URL, Intl, setTimeout, clearTimeout, ...values
  }, { filename });
}

function waitUntil(predicate) {
  return (async () => {
    for (let i = 0; i < 30; i++) {
      if (predicate()) return;
      await tick();
    }
    assert.fail("asynchronous setup did not complete");
  })();
}

function callListener(listener, message, sender = {}) {
  return new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("No response to " + message.type)), 1200);
    const handled = listener(message, sender, (reply) => {
      clearTimeout(guard);
      resolve(clone(reply));
    });
    if (handled !== true) {
      clearTimeout(guard);
      reject(new Error("Listener did not claim " + message.type));
    }
  });
}

function background(options = {}) {
  let listener;
  let navListener;
  let pageLoaded;
  const injections = [];
  const calls = [];
  const rules = options.rules || [A, B];
  const grants = options.grants || new Set(["https://watch.example/*", "https://player.example/*"]);
  const runtime = {
    onMessage: { addListener(fn) { listener = fn; } }
  };
  function adapter(fn) {
    return options.useChrome
      ? (...args) => { const callback = args.pop(); assert.equal(typeof callback, "function"); callback(fn(...args)); }
      : async (...args) => fn(...args);
  }
  const api = {
    runtime,
    storage: { local: { get: adapter(() => ({ [prefix + "allowedSites"]: rules, [prefix + "skipSeconds"]: 30, [prefix + "embeddedPlayers"]: options.embeddedPlayers === true })) } },
    tabs: {
      query: adapter(() => [{ id: 8, url: options.activeUrl || A }]),
      sendMessage: adapter((tabId, message, frame) => {
        assert.equal(tabId, 8);
        calls.push(clone({ message, frame }));
        if (message.type === "ANISKIPPER_PING") {
          if (frame.frameId === 7) throw new Error("gone");
          return { ok: true, siteAllowed: true, hasVideo: true, playerScore: frame.frameId === 3 ? 1.2 : 0.3 };
        }
        if (message.type === "ANISKIPPER_SKIP") {
          if (options.lostAck) throw new Error("receiver disappeared");
          return { ok: true, skippedSeconds: 12.5 };
        }
      })
    },
    permissions: { contains: async ({ origins }) => origins.every((origin) => grants.has(origin)) },
    scripting: { executeScript: adapter((options) => { injections.push(clone(options)); }) },
    webNavigation: {
      getAllFrames: adapter(() => options.frames || [{ frameId: 7 }, { frameId: 3 }, { frameId: 0 }, { frameId: 3 }]),
      onDOMContentLoaded: { addListener(fn) { pageLoaded = fn; } },
      onHistoryStateUpdated: { addListener(fn) { navListener = fn; } }
    }
  };
  evaluate("background/background.js", { [options.useChrome ? "chrome" : "browser"]: api });
  return { calls, injections, navListener, pageLoaded, ask: (message, sender) => callListener(listener, message, sender) };
}

test("popup probes frames once then seeks only the best video, also with Chrome callback APIs", async () => {
  for (const useChrome of [false, true]) {
    const app = background({ useChrome });
    assert.deepEqual(await app.ask({ type: "ANISKIPPER_SKIP_ACTIVE_TAB", seconds: 40 }), { ok: true, skippedSeconds: 12.5 });
    assert.deepEqual(app.calls.filter((x) => x.message.type === "ANISKIPPER_PING").map((x) => x.frame.frameId), [0, 3, 7]);
    assert.deepEqual(app.calls.filter((x) => x.message.type === "ANISKIPPER_SKIP"), [
      { message: { type: "ANISKIPPER_SKIP", seconds: 40 }, frame: { frameId: 3 } }
    ]);
  }
});

test("a missing skip acknowledgement never seeks another frame", async () => {
  const app = background({ lostAck: true });
  assert.equal((await app.ask({ type: "ANISKIPPER_SKIP_ACTIVE_TAB" })).ok, false);
  assert.deepEqual(app.calls.filter((x) => x.message.type === "ANISKIPPER_SKIP").map((x) => x.frame.frameId), [3]);
});

test("missing browser grant and adjacent paths fail closed without contacting frames", async () => {
  for (const options of [{ grants: new Set() }, { activeUrl: A + "-other" }]) {
    const app = background(options);
    assert.equal((await app.ask({ type: "ANISKIPPER_SKIP_ACTIVE_TAB" })).ok, false);
    assert.equal(app.calls.length, 0);
  }
});

test("same-origin embeds inherit only top authorization; cross-origin embeds require own path and grant", async () => {
  const grants = new Set(["https://watch.example/*", "https://player.example/*"]);
  const app = background({ grants });
  const ask = (top, frame) => app.ask({ type: "ANISKIPPER_IS_SITE_ALLOWED" }, { tab: { id: 8, url: top }, frameId: 3, url: frame });
  assert.equal((await ask(A, "https://watch.example/player")).allowed, true);
  assert.equal((await ask(A, B)).allowed, true);
  assert.equal((await ask(A + "-other", B)).allowed, false);
  assert.equal((await ask(A, B + "-other")).allowed, false);
  grants.delete("https://player.example/*");
  assert.equal((await ask(A, B)).allowed, false);
});

test("top-level navigation refreshes authorization but nested navigation does not", async () => {
  const app = background();
  app.navListener({ tabId: 8, frameId: 3 });
  app.navListener({ tabId: 8, frameId: 0 });
  await tick();
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].message.type, "ANISKIPPER_REFRESH_PERMISSION");
});

class Element {
  constructor(tag = "") {
    this.tag = tag;
    this.value = "";
    this.textContent = "";
    this.style = {};
    this.attrs = {};
    this.handlers = new Map();
    this.children = [];
    this.offsetWidth = 100;
    this.offsetHeight = 32;
    this.isConnected = true;
  }
  addEventListener(type, fn) { this.handlers.set(type, fn); }
  setAttribute(name, value) { this.attrs[name] = value; }
  appendChild(node) { node.parentElement = this; this.children.push(node); }
  insertBefore(node, before) { node.parentElement = this; this.children.splice(this.children.indexOf(before), 0, node); }
  replaceChildren() { this.children = []; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((node) => node !== this); }
  matches() { return false; }
  closest() { return null; }
}

function video({ duration = 100, currentTime = 20, onScreen = true, playing = true, ranges, area = 300 } = {}) {
  return Object.assign(new Element("video"), {
    readyState: 2, paused: !playing, ended: false, duration, currentTime,
    seekable: { length: ranges?.length ?? 0, start: (i) => ranges[i][0], end: (i) => ranges[i][1] },
    getBoundingClientRect() { return { left: onScreen ? 0 : -5000, right: onScreen ? area : -3000, top: 0, bottom: 200, width: area, height: 200 }; }
  });
}

async function content(videos, { permit = true, embedded = false, position = "left", fullscreen = null } = {}) {
  let listener;
  let onPermissionChange;
  let response = { ok: true, allowed: permit };
  let queries = 0;
  let observed = 0;
  const frames = [];
  const document = Object.assign(new Element("document"), {
    documentElement: new Element("html"), fullscreenElement: fullscreen,
    createElement: (tag) => new Element(tag),
    querySelectorAll: (selector) => { assert.equal(selector, "video"); queries++; return videos; }
  });
  const window = Object.assign(new Element("window"), {
    location: { href: A }, innerWidth: 1024, innerHeight: 768,
    getComputedStyle: () => ({ opacity: "1", visibility: "visible", display: "block" })
  });
  window.top = embedded ? {} : window;
  evaluate("content/content-script.js", {
    Element, window, document,
    requestAnimationFrame: (fn) => frames.push(fn),
    MutationObserver: class { observe() { observed++; } disconnect() { observed--; } },
    // Overlay timers are not under test; they must not keep the test process alive.
    setTimeout: () => 1,
    clearTimeout: () => {},
    browser: {
      runtime: {
        sendMessage: async () => {
          if (response instanceof Error) throw response;
          return response;
        },
        onMessage: { addListener(fn) { listener = fn; } }
      },
      storage: {
        local: { get: async () => ({ [prefix + "allowedSites"]: [A], [prefix + "overlaySide"]: position }) },
        onChanged: { addListener(fn) { onPermissionChange = fn; } }
      }
    }
  });
  await waitUntil(() => listener);
  while (frames.length) frames.shift()();
  return {
    document, window, queries: () => queries, observed: () => observed,
    updatePermission: (next) => { response = next; },
    onPermissionChange,
    ask: (message) => callListener(listener, message)
  };
}

test("an unapproved page is not scanned, observed or modified", async () => {
  const media = video();
  const app = await content([media], { permit: false });
  assert.equal(app.queries(), 0);
  assert.equal(app.observed(), 0);
  assert.equal(app.document.documentElement.children.length, 0);
  assert.equal((await app.ask({ type: "ANISKIPPER_SKIP" })).ok, false);
  assert.equal(media.currentTime, 20);
});

test("content ignores hidden players and reports actual duration-limited seek", async () => {
  const offscreen = video({ onScreen: false, area: 2500 });
  const main = video({ duration: 30, currentTime: 20 });
  const app = await content([offscreen, main]);
  assert.equal((await app.ask({ type: "ANISKIPPER_PING" })).hasVideo, true);
  assert.deepEqual(await app.ask({ type: "ANISKIPPER_SKIP", seconds: 90 }), { ok: true, skippedSeconds: 9.75 });
  assert.equal(main.currentTime, 29.75);
  assert.equal(offscreen.currentTime, 20);
});

test("on live streams the jump stays inside the last seekable range below the requested time", async () => {
  const media = video({ duration: Infinity, ranges: [[10, 25], [90, 100]] });
  const app = await content([media]);
  assert.deepEqual(await app.ask({ type: "ANISKIPPER_SKIP", seconds: 10 }), { ok: true, skippedSeconds: 5 });
  assert.equal(media.currentTime, 25);
  assert.equal((await app.ask({ type: "ANISKIPPER_SKIP", seconds: 10 })).ok, false);
});

test("background failure in embedded video fails closed, clearing existing overlay", async () => {
  const media = video();
  const app = await content([media], { embedded: true });
  assert.equal(app.observed(), 1);
  assert.equal(app.document.documentElement.children.length, 1);
  app.updatePermission(new Error("disconnected"));
  assert.equal((await app.ask({ type: "ANISKIPPER_SKIP" })).ok, false);
  assert.equal(media.currentTime, 20);
  assert.equal(app.observed(), 0);
  assert.equal(app.document.documentElement.children.length, 0);
});

test("shortcut ignores held keys, IME, editable content, and disallowed SPA paths", async () => {
  const media = video({ duration: 300 });
  const app = await content([media]);
  const keydown = app.document.handlers.get("keydown");
  let prevented = 0;
  const keyboard = { isTrusted: true, code: "KeyS", altKey: true, shiftKey: true, target: new Element(), preventDefault: () => prevented++, stopPropagation() {} };
  keydown({ ...keyboard, repeat: true });
  keydown({ ...keyboard, isComposing: true });
  keydown({ ...keyboard, target: Object.assign(new Element(), { isContentEditable: true }) });
  app.window.location.href = A + "-other";
  keydown(keyboard);
  await tick();
  assert.equal(media.currentTime, 20);
  assert.equal(prevented, 0);
});

async function popup({ rules = [], decision = true, grants = new Set(), active = A, hash = "", embedSetting = false, allowed = false, ping = { ok: true } } = {}) {
  const elements = new Map();
  const trace = [];
  let gesture = false;
  evaluate("popup/popup.js", {
    window: Object.assign(new Element("window"), { location: { hash }, close() { trace.push("close"); } }),
    document: {
      body: { dataset: {} },
      documentElement: new Element("html"), querySelectorAll: () => [],
      createElement: (tag) => new Element(tag),
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, Object.assign(new Element(id), { dataset: {} }));
        return elements.get(id);
      }
    },
    browser: {
      runtime: { getURL(path) { return "moz-extension://fixture/" + path; }, async sendMessage(message) {
        trace.push(message.type);
        if (message.type === "ANISKIPPER_GET_ACTIVE_TAB_STATUS") return { ok: true, url: active, allowed };
        if (message.type === "ANISKIPPER_PING_ACTIVE_TAB") return ping;
        return { ok: true };
      } },
      tabs: { async create(details) { trace.push(["tab", details.url, details.active]); } },
      permissions: {
        async contains({ origins }) { return origins.every((origin) => grants.has(origin)); },
        async request({ origins }) {
          assert.equal(gesture, true, "permission request lost the user gesture");
          trace.push("request:" + origins.join(","));
          if (decision) origins.forEach((origin) => grants.add(origin));
          return decision;
        },
        async remove({ origins }) { trace.push("remove:" + origins.join(",")); return origins.map((origin) => grants.delete(origin)).every(Boolean); }
      },
      storage: { local: {
        async get() { return { [prefix + "allowedSites"]: rules, [prefix + "embeddedPlayers"]: embedSetting }; },
        async set(values) { if (prefix + "embeddedPlayers" in values) trace.push(["save-embeds", values[prefix + "embeddedPlayers"], values[prefix + "allowedSites"] === undefined ? undefined : clone(values[prefix + "allowedSites"])]); else trace.push(["save", clone(values[prefix + "allowedSites"])]); }
      } }
    }
  });
  await waitUntil(() => elements.get(hash ? "permissionAccept" : "addCurrentSite")?.handlers.has("click"));
  return {
    trace, elements,
    click(node, trusted = true) {
      gesture = trusted;
      try { node.handlers.get("click")({ isTrusted: trusted }); }
      finally { gesture = false; }
    }
  };
}

const broadGrants = ["http://*/*", "https://*/*"];
const broadRequest = "request:" + broadGrants.join(",");

test("add-current opens setup for the pending site without requesting browser access from the popup", async () => {
  const app = await popup();
  app.click(app.elements.get("addCurrentSite"));
  await waitUntil(() => app.trace.includes("close"));
  const hash = "#setup=" + encodeURIComponent("https://watch.example/");
  assert.deepEqual(app.trace, ["ANISKIPPER_GET_ACTIVE_TAB_STATUS", ["tab", "moz-extension://fixture/popup/popup.html" + hash, true], "close"]);
  const page = await popup({ hash });
  page.click(page.elements.get("permissionAccept"), false);
  assert.deepEqual(page.trace, []);
  page.click(page.elements.get("permissionAccept"));
  await waitUntil(() => page.trace.includes("ANISKIPPER_SYNC_SITE_ACCESS"));
  assert.deepEqual(page.trace, [broadRequest, ["save-embeds", true, ["https://watch.example/"]], "ANISKIPPER_SYNC_SITE_ACCESS"]);
  assert.equal(page.elements.get("permissionStatus").textContent, "statusSiteEnabledReload");
});

test("after one-time setup more sites go straight to the list without a browser prompt", async () => {
  const app = await popup({ grants: new Set(broadGrants), embedSetting: true, active: B });
  app.click(app.elements.get("addCurrentSite"));
  await waitUntil(() => app.trace.includes("ANISKIPPER_SYNC_SITE_ACCESS"));
  assert.deepEqual(app.trace, ["ANISKIPPER_GET_ACTIVE_TAB_STATUS", ["save", ["https://player.example/"]], "ANISKIPPER_SYNC_SITE_ACCESS"]);
});

test("declining setup does not save the pending site or enable embedded players", async () => {
  const app = await popup({ decision: false });
  app.elements.get("siteInput").value = "http://watch.example:8080/series";
  app.click(app.elements.get("addSiteManual"));
  await waitUntil(() => app.trace.includes("close"));
  assert.equal(app.elements.get("siteInput").value, "http://watch.example:8080/series");
  assert.equal(app.trace.some((value) => typeof value === "string" && value.startsWith("request:")), false);
  const page = await popup({ hash: "#setup=" + encodeURIComponent("http://watch.example:8080/series"), decision: false });
  page.click(page.elements.get("permissionAccept"));
  await waitUntil(() => page.elements.get("permissionStatus").textContent === "statusSitePermissionDenied");
  assert.deepEqual(page.trace, [broadRequest]);
});

test("removing one sibling rule keeps permission until the final host rule is removed", async () => {
  const pattern = "https://watch.example/*";
  const grants = new Set([pattern]);
  const app = await popup({ rules: [A, "https://watch.example:8080/other"], grants });
  const removeFirst = () => app.click(app.elements.get("siteList").children[0].children.find((el) => el.className === "remove-site"));
  removeFirst();
  await waitUntil(() => app.elements.get("status").textContent === "statusSiteRemoved");
  assert.equal(grants.has(pattern), true);
  assert.equal(app.trace.includes("remove:" + pattern), false);
  removeFirst();
  await waitUntil(() => !grants.has(pattern));
  assert.equal(app.trace.filter((entry) => entry === "remove:" + pattern).length, 1);
});

test("existing stored rules without a browser grant offer a direct regrant button", async () => {
  const app = await popup({ rules: [A] });
  const grantButton = () => app.elements.get("siteList").children[0].children.find((el) => el.className === "grant-site");
  await waitUntil(grantButton);
  app.click(grantButton());
  await waitUntil(() => app.trace.includes("close"));
  assert.deepEqual(app.trace.slice(-2), [["tab", "moz-extension://fixture/popup/popup.html#setup=" + encodeURIComponent(A), true], "close"]);
});

test("optional automatic embed mode respects the approved top path, document, and full browser consent", async () => {
  const wildcard = ["http://*/*", "https://*/*"];
  const hostGrants = ["https://watch.example/*", "https://player.example/*"];
  const frames = [
    { frameId: 0, url: A },
    { frameId: 3, url: B, documentId: "foreign-document" },
    { frameId: 4, url: "about:blank" },
    { frameId: 5, url: "https://watch.example/same-origin" },
    { frameId: 6, url: B, errorOccurred: true }
  ];
  const sender = { tab: { id: 8, url: A }, frameId: 3, url: B };
  for (const [mode, grants, expected] of [
    [false, [...hostGrants, ...wildcard], false],
    [true, hostGrants, false],
    [true, [...hostGrants, ...wildcard], true]
  ]) {
    const app = background({ rules: [A], embeddedPlayers: mode, grants: new Set(grants), frames });
    assert.equal((await app.ask({ type: "ANISKIPPER_IS_SITE_ALLOWED" }, sender)).allowed, expected);
    await app.ask({ type: "ANISKIPPER_PING_ACTIVE_TAB" });
    assert.equal(app.injections.length, expected ? 1 : 0);
    if (expected) assert.deepEqual(app.injections[0], {
      target: { tabId: 8, documentIds: ["foreign-document"] },
      files: ["content/content-script.js"]
    });
  }
  const adjacent = A + "-other";
  const denied = background({ rules: [A], activeUrl: adjacent, embeddedPlayers: true,
    grants: new Set([...hostGrants, ...wildcard]), frames: [{ frameId: 0, url: adjacent }, ...frames.slice(1)] });
  assert.equal((await denied.ask({ type: "ANISKIPPER_IS_SITE_ALLOWED" }, { ...sender, tab: { id: 8, url: adjacent } })).allowed, false);
  await denied.ask({ type: "ANISKIPPER_PING_ACTIVE_TAB" });
  assert.deepEqual(denied.injections, []);
  denied.pageLoaded({ tabId: 8, frameId: 3 });
  await tick();
  assert.deepEqual(denied.injections, []);
});

test("first-run setup asks once for access without adding a site by itself", async () => {
  const grants = new Set();
  const setup = await popup({ hash: "#setup", grants });
  assert.deepEqual(setup.trace, []);
  setup.click(setup.elements.get("permissionAccept"));
  await waitUntil(() => setup.elements.get("permissionStatus").textContent === "statusSetupComplete");
  assert.deepEqual([...grants], broadGrants);
  assert.deepEqual(setup.trace, [broadRequest, ["save-embeds", true, undefined]]);
  const normal = await popup({ grants, embedSetting: true, rules: [A] });
  const remove = normal.elements.get("siteList").children[0].children.find((el) => el.className === "remove-site");
  normal.click(remove);
  await waitUntil(() => normal.elements.get("status").textContent === "statusSiteRemoved");
  assert.deepEqual([...grants], broadGrants);
  assert.equal(normal.trace.some((value) => typeof value === "string" && value.startsWith("remove:")), false);
});

test("the player overlay matches the lavender popup and keeps keyboard focus visible", async () => {
  const app = await content([video()]);
  const root = app.document.documentElement.children[0];
  const [panel] = root.children;
  const [button, hint] = panel.children;
  assert.match(panel.style.cssText, /background:rgba\(21,20,28/);
  assert.match(button.style.cssText, /background:#1c1a25.*color:#f7f5fb/);
  assert.match(hint.style.cssText, /background:#292438.*color:#eee2ff/);
  app.document.activeElement = button;
  button.handlers.get("focus")();
  assert.equal(button.style.outline, "2px solid #eee2ff");
  assert.equal(root.style.opacity, "1");
  app.document.activeElement = null;
  button.handlers.get("blur")();
  assert.equal(button.style.outline, "");
});

test("stored corners place the player overlay correctly in normal and full-screen playback", async () => {
  for (const [position, x, y, fx, fy] of [
    ["left", "14px", "84px", "18px", "auto"],
    ["right", "186px", "84px", "auto", "auto"],
    ["top-left", "14px", "14px", "18px", "18px"],
    ["top-right", "186px", "14px", "auto", "18px"]
  ]) {
    const inline = await content([video()], { position });
    const overlay = inline.document.documentElement.children[0];
    assert.deepEqual([overlay.style.left, overlay.style.top], [x, y]);
    const fullscreen = Object.assign(new Element(), { contains: () => true });
    await content([video()], { position, fullscreen });
    const fullOverlay = fullscreen.children[0];
    assert.deepEqual([fullOverlay.style.left, fullOverlay.style.top], [fx, fy]);
    assert.equal(fullOverlay.style.bottom, position.startsWith("top-") ? "auto" : "98px");
    assert.equal(fullOverlay.style.right, position.endsWith("right") ? "18px" : "auto");
  }
});

test("popup visibly distinguishes reload guidance and a detected player", async () => {
  const detected = await popup({ allowed: true, ping: { ok: true, allowed: true, hasVideo: true } });
  assert.equal(detected.elements.get("status").textContent, "statusPlayerDetected");
  assert.equal(detected.elements.get("status").attrs["data-tone"], "ok");
  const pending = await popup({ allowed: true, ping: { ok: false, needsReload: true, error: "Reload this tab once" } });
  assert.equal(pending.elements.get("status").textContent, "Reload this tab once");
  assert.equal(pending.elements.get("status").attrs["data-tone"], "attention");
});
