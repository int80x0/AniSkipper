/* Opt-in smoke test for real, installed Firefox and Chromium. Uses only Node built-ins,
 * PowerShell for extracting the Chromium ZIP, exact release artifacts and temporary profiles.
 * Optional ANISKIPPER_SMOKE_VIDEO takes a local seekable WebM fixture. Playback setup grants website
 * permissions only inside throwaway profiles; native consent-dialog UI is not asserted.
 * Optional ANISKIPPER_SCREENSHOT writes a 1280×800 PNG of the packaged Chromium interface.
 * node tools/browser-smoke.cjs <firefox.exe> <chrome.exe> <firefox.xpi> <chrome.zip>
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const [firefoxBin, chromiumBin, xpi, zip] = process.argv.slice(2).map((arg) => resolve(arg));
assert(firefoxBin && chromiumBin && xpi && zip, "Supply Firefox, Chromium, XPI and ZIP paths.");
const geckoId = "aniskipper@80x0.de";
const uuid = "623e95d8-6de2-43fa-9004-e44341bf15f6";
const chromiumFlags = [
  "--headless=new", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-component-update", "--disable-sync",
  "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"
];

function launch(binary, args, extraEnv = {}) {
  const child = spawn(binary, args, { windowsHide: true, env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  child.stdout.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  child.on("error", (error) => { log += String(error); });
  return { child, log: () => log };
}

async function stop(browser) {
  if (!browser || !browser.child.pid || browser.child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill.exe", ["/PID", String(browser.child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore"
      });
    } catch { browser.child.kill(); }
  } else {
    browser.child.kill();
  }
  await Promise.race([once(browser.child, "exit").catch(() => {}), delay(1000)]);
}

async function poll(probe, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await delay(120);
  }
  throw new Error("Timed out: " + label + (last ? " (" + last.message + ")" : ""));
}

async function connect(address) {
  const url = new URL(address);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Browser debugging must stay local.");
  const ws = new WebSocket(url);
  const messages = new Map();
  let nextId = 0;
  try {
    await new Promise((resolveOpen, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket connection timeout")), 4000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolveOpen(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("WebSocket connection failed")); }, { once: true });
    });
  } catch (error) {
    ws.close();
    throw error;
  }
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    const listener = messages.get(packet.id);
    if (!listener) return;
    messages.delete(packet.id);
    clearTimeout(listener.timer);
    if (packet.error || packet.type === "error") {
      listener.reject(new Error(listener.method + ": " + JSON.stringify(packet)));
    } else {
      listener.resolve(packet.result);
    }
  });
  return {
    close: () => ws.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Browser connection closed"));
        const timer = setTimeout(() => {
          messages.delete(id);
          reject(new Error(method + " timed out"));
        }, method === "session.new" ? 15000 : 5000);
        messages.set(id, { resolve, reject, timer, method });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
  };
}

const infoExpression = [
  "(async () => {",
  "const api = globalThis.browser ?? globalThis.chrome;",
  "if (!api?.runtime?.getManifest || document.readyState !== 'complete') return null;",
  "const mf = api.runtime.getManifest();",
  "const permission = await api.permissions.getAll();",
  "const scripts = await api.scripting.getRegisteredContentScripts();",
  "return {version: mf.version, mv: mf.manifest_version, title: document.querySelector('.brand h1')?.textContent,",
  "logo: document.querySelector('.brand-logo')?.naturalWidth, logoBorder: getComputedStyle(document.querySelector('.brand-logo')).borderTopWidth, style: getComputedStyle(document.querySelector('#settingsView')).display,",
  "config: document.querySelector('#skipSeconds')?.value, background: api.extension?.getBackgroundPage?.()?.document.querySelector('script[src*=\"background.js\"]')?.src ?? null,",
  "hosts: permission.origins ?? [], registered: scripts.length};",
  "})()"
].join(" ");

function check(result) {
  assert.match(result.version, /^\d+\.\d+\.\d+$/);
  assert.equal(result.mv, 3);
  assert.equal(result.title, "AniSkipper");
  assert(result.logo > 0, "Packaged logo did not load");
  assert.equal(result.logoBorder, "0px", "A second border frames the logo");
  assert(result.style, "Popup layout missing");
  assert.equal(result.config, "90", "Packaged popup JS did not initialize");

  assert.deepEqual(result.hosts, [], "Fresh install has website access before user permission");
  assert.equal(result.registered, 0, "Fresh install registered scripts before user permission");
}

async function localVideo() {
  const filename = process.env.ANISKIPPER_SMOKE_VIDEO;
  if (!filename) return null;
  const bytes = await fs.readFile(resolve(filename));
  const server = createServer((request, response) => {
    if (request.url === "/clip.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end('<!doctype html><title>AniSkipper playback fixture</title><div style="width:450px;position:relative"><video controls preload="auto" width="450" src="/clip.webm"></video></div>');
    } else if (request.url === "/clip.webm") {
      const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      const start = match ? Math.min(Number(match[1]), bytes.length - 1) : 0;
      const end = match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
      const chunk = bytes.subarray(start, end + 1);
      const headers = { "Content-Type": "video/webm", "Content-Length": chunk.length, "Accept-Ranges": "bytes" };
      if (match) headers["Content-Range"] = "bytes " + start + "-" + end + "/" + bytes.length;
      response.writeHead(match ? 206 : 200, headers).end(chunk);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  if (process.env.ANISKIPPER_SMOKE_EMBEDS !== "1") {
    return { url: origin + "/clip.html", close: () => server.close() };
  }
  const top = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end('<!doctype html><title>AniSkipper iframe fixture</title><iframe style="border:0" width="600" height="420" src="' + origin.replace('127.0.0.1', 'localhost') + '/clip.html"></iframe>');
  });
  top.listen(0, "127.0.0.1");
  try { await once(top, "listening"); } catch (error) { server.close(); throw error; }
  const topOrigin = "http://127.0.0.1:" + top.address().port;
  return { url: origin + "/clip.html", embedRule: topOrigin + "/approved",
    otherPage: topOrigin + "/other", close: () => { server.close(); top.close(); } };
}

const permissionPattern = "http://127.0.0.1/*";
const registration = "(async () => { const bound = await (globalThis.browser ?? chrome).scripting.getRegisteredContentScripts(); return bound.length && bound[0].matches; })()";
const currentTime = "document.querySelector('video')?.currentTime";
const buttonCenter = "(() => { const b=document.querySelector('#aniskipper-floating-control button')?.getBoundingClientRect();return b?.width > 10 && [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)]; })()";
const addRule = (url) => "document.querySelector('#siteInput').value = " + JSON.stringify(url) + "; document.querySelector('#addSiteManual').click(); true";

async function firefox(workspace, fixture) {
  const profile = join(workspace, "firefox-profile");
  await fs.mkdir(profile);
  const prefs = {
    "extensions.webextensions.uuids": JSON.stringify({ [geckoId]: uuid }),
    "network.captive-portal-service.enabled": false,
    "network.connectivity-service.enabled": false,
    "datareporting.healthreport.uploadEnabled": false,
    "extensions.update.enabled": false,
    "browser.newtabpage.activity-stream.feeds.telemetry": false,
    "browser.startup.homepage_override.mstone": "ignore",
    "browser.shell.checkDefaultBrowser": false,
    "toolkit.telemetry.enabled": false,
    "datareporting.policy.dataSubmissionEnabled": false,
    "app.normandy.enabled": false
  };
  if (fixture) prefs["extensions.webextOptionalPermissionPrompts"] = false;
  await fs.writeFile(join(profile, "user.js"), Object.entries(prefs).map(([key, value]) =>
    "user_pref(" + JSON.stringify(key) + ", " + JSON.stringify(value) + ");"
  ).join("\n"));
  const browser = launch(firefoxBin, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0", "--remote-allow-system-access", "about:blank"], { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" });
  let bidi;
  try {
    const base = await poll(() => browser.log().match(/WebDriver BiDi listening on (ws:\/\/\S+)/)?.[1], "Firefox WebDriver", 20000);
    bidi = await connect(base.replace(/\/$/, "") + "/session");
    const { capabilities } = await bidi.send("session.new", { capabilities: { alwaysMatch: {} } });
    const install = await bidi.send("webExtension.install", { extensionData: { type: "base64", value: (await fs.readFile(xpi)).toString("base64") } });
    assert.equal(install.extension, geckoId);
    const installed = await bidi.send("webExtension.moz:listExtensions");
    const extension = installed.extensions.find(({ id }) => id === geckoId);
    assert.equal(extension?.isActive, true);
    const { context } = await bidi.send("browsingContext.create", { type: "tab" });
    await bidi.send("browsingContext.navigate", { context, url: "moz-extension://" + uuid + "/popup/popup.html", wait: "complete" });
    const evaluate = async (target, expr, userActivation = false) => {
      const data = await bidi.send("script.evaluate", { expression: "(async () => JSON.stringify(await (" + expr + ")))()", target: { context: target }, awaitPromise: true, userActivation });
      if (data.type !== "success") throw new Error(JSON.stringify(data.exceptionDetails));
      return data.result.value === undefined ? undefined : JSON.parse(data.result.value);
    };
    const result = await poll(async () => {
      const info = await evaluate(context, infoExpression);
      return info?.config && info;
    }, "Firefox packaged popup");
    check(result);
    assert.match(result.background ?? "", /\/background\/background\.js$/, "Packaged Firefox background script not loaded");
    console.log("Firefox " + capabilities.browserVersion + ": packaged XPI installed; popup/assets/background work; no initial host grants or injected scripts.");
    const clickView = async (target, selector) => {
      const [x, y] = await evaluate(target, `(() => {const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView();const r=e.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()`);
      await bidi.send("input.performActions", { context: target, actions: [{type:"pointer", id:"popup", parameters:{pointerType:"mouse"}, actions:[{type:"pointerMove", x,y,duration:0},{type:"pointerDown",button:0},{type:"pointerUp",button:0}]}] });
    };
    const grantTab = async (hash) => await poll(async () => {
      const tabs = (await bidi.send("browsingContext.getTree", { maxDepth: 0 })).contexts;
      const match = tabs.find(({ url }) => url.endsWith(hash));
      if (!match) return false;
      // A toolbar popup closes; the BiDi-created view may be retained by Firefox.
      return (await evaluate(match.context, "!document.querySelector('#permissionAccept')?.disabled && !document.querySelector('#permissionView')?.hidden")) && match.context;
    }, "Firefox separate permission tab");
    const firstRun = await grantTab("#setup");
    const style = await evaluate(firstRun, "(() => { const s = getComputedStyle(document.body); return { repeat: s.backgroundRepeat, covers: document.body.getBoundingClientRect().height >= innerHeight, visible: !document.querySelector('#permissionView').hidden, fits: document.documentElement.scrollWidth <= innerWidth }; })()");
    assert.deepEqual(style, { repeat: "no-repeat", covers: true, visible: true, fits: true });
    assert.equal(await evaluate(firstRun, "browser.permissions.contains({origins:['http://*/*','https://*/*']})"), false);
    await bidi.send("browsingContext.close", { context: firstRun });
    console.log("Firefox: fresh install opened the setup tab without a grant; full-height layout has no tiling.");
    if (fixture) {
      await evaluate(context, "document.querySelector('#siteInput').value = " + JSON.stringify(fixture.url));
      await clickView(context, "#addSiteManual");
      const sitePermissions = await grantTab("#setup=" + encodeURIComponent(fixture.url));
      assert.equal(await evaluate(sitePermissions, "browser.permissions.contains({origins:['http://*/*','https://*/*']})"), false);
      assert.equal(await evaluate(sitePermissions, "browser.storage.local.get('aniskipper.allowedSites').then(x=>Boolean(x['aniskipper.allowedSites']?.length))"), false);
      await clickView(sitePermissions, "#permissionAccept");
      try {
        assert.deepEqual(await poll(() => evaluate(sitePermissions, registration), "Firefox optional site registration", 6000), [permissionPattern]);
        assert.equal(await evaluate(sitePermissions, "browser.permissions.contains({origins:['http://*/*','https://*/*']})"), true);
      } catch (error) {
        console.error("Firefox setup after click:", await evaluate(sitePermissions, "(async () => ({status:document.querySelector('#permissionStatus').textContent, permissions:await browser.permissions.getAll(), storage:await browser.storage.local.get(null), scripts:await browser.scripting.getRegisteredContentScripts()}))()"));
        throw error;
      }
      await bidi.send("browsingContext.close", { context: sitePermissions });
      const { context: nextRule } = await bidi.send("browsingContext.create", { type: "tab" });
      await bidi.send("browsingContext.navigate", { context: nextRule, url: "moz-extension://" + uuid + "/popup/popup.html", wait: "complete" });
      await poll(() => evaluate(nextRule, "Boolean(document.querySelector('#skipSeconds')?.value)"), "Firefox popup after setup");
      const secondRule = fixture.embedRule ?? new URL("/second-local-rule", fixture.url).href;
      await evaluate(nextRule, "document.querySelector('#siteInput').value = " + JSON.stringify(secondRule));
      await clickView(nextRule, "#addSiteManual");
      await poll(() => evaluate(nextRule, "browser.storage.local.get('aniskipper.allowedSites').then(x=>x['aniskipper.allowedSites']?.includes(" + JSON.stringify(secondRule) + "))"), "Firefox direct second rule");
      assert.equal((await bidi.send("browsingContext.getTree", { maxDepth: 0 })).contexts.some(({url}) => /#setup(?:=|$)/.test(url)), false);
      console.log("Firefox: trusted one-time setup saved the pending rule; a second rule saved without another setup.");
      const { context: fixtureContext } = await bidi.send("browsingContext.create", { type: "tab" });
      await bidi.send("browsingContext.navigate", { context: fixtureContext, url: fixture.url, wait: "complete" });
      const move = (x, y) => ({ type: "pointerMove", x, y, duration: 0 });
      const pointer = (actions) => [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }];
      const send = (actions) => bidi.send("input.performActions", { context: fixtureContext, actions: pointer(actions) });
      await poll(() => evaluate(fixtureContext, "document.querySelector('video')?.readyState >= 2"), "Firefox local playback");
      await send([move(100, 100)]);
      const [x, y] = await poll(() => evaluate(fixtureContext, buttonCenter), "Firefox in-player control");
      await send([move(x, y), { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]);
      const after = await poll(async () => {
        const value = await evaluate(fixtureContext, currentTime);
        return value > 0.5 && value;
      }, "Firefox actual seek");
      console.log("Firefox: optional host request via popup, dynamic injection and trusted in-player click seek (" + after.toFixed(2) + " s) passed.");
    }
    if (fixture?.embedRule) {
      const { context: parent } = await bidi.send("browsingContext.create", { type: "tab" });
      const loadChild = async (url) => {
        await bidi.send("browsingContext.navigate", { context: parent, url, wait: "complete" });
        return await poll(async () => (await bidi.send("browsingContext.getTree", { root: parent, maxDepth: 1 })).contexts[0]?.children?.[0]?.context, "Firefox cross-origin frame");
      };
      const child = await loadChild(fixture.embedRule);
      await poll(() => evaluate(child, "document.querySelector('video')?.readyState >= 2 && !!document.querySelector('#aniskipper-floating-control')"), "Firefox cross-origin in-player control");
      const [x, y] = await evaluate(parent, "(() => { const r=document.querySelector('iframe').getBoundingClientRect();return [Math.round(r.x+100),Math.round(r.y+100)]; })()");
      await bidi.send("input.performActions", { context: parent, actions: [{type:"pointer", id:"embed", parameters:{pointerType:"mouse"}, actions:[{type:"pointerMove",x,y,duration:0}]}] });
      const center = await poll(() => evaluate(child, buttonCenter), "Firefox cross-origin player button");
      await bidi.send("input.performActions", { context: child, actions: [{type:"pointer", id:"frame-player", parameters:{pointerType:"mouse"}, actions:[{type:"pointerMove",x:center[0],y:center[1],duration:50},{type:"pointerDown",button:0},{type:"pointerUp",button:0}]}] });
      await poll(async () => (await evaluate(child, currentTime)) > 0.5, "Firefox cross-origin real seek");
      const blocked = await loadChild(fixture.otherPage);
      await poll(() => evaluate(blocked, "document.querySelector('video')?.readyState >= 2"), "Firefox unapproved-page playback");
      assert.equal(await evaluate(blocked, "Boolean(document.querySelector('#aniskipper-floating-control'))"), false);
      console.log("Firefox: approved parent loaded and sought a cross-origin video; adjacent unapproved parent remained inactive.");
    }
    await bidi.send("webExtension.uninstall", { extension: geckoId });
    await bidi.send("session.end");
  } catch (error) {
    console.error(browser.log().slice(-4000));
    throw error;
  } finally {
    bidi?.close();
    await stop(browser);
  }
}

async function chromium(workspace, fixture) {
  const profile = join(workspace, "chromium-profile");
  const source = join(workspace, "chromium-package");
  await fs.mkdir(profile);
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:ANISKIPPER_SMOKE_ZIP,$env:ANISKIPPER_SMOKE_SOURCE)"
  ], { env: { ...process.env, ANISKIPPER_SMOKE_ZIP: zip, ANISKIPPER_SMOKE_SOURCE: source }, windowsHide: true });
  const browser = launch(chromiumBin, [
    ...chromiumFlags, "--user-data-dir=" + profile,
    "--disable-extensions-except=" + source, "--load-extension=" + source, "about:blank"
  ]);
  let cdp;
  let page;
  let worker;
  let settings;
  let video;
  let popup;
  let layoutPage;
  try {
    const [port] = await poll(async () =>
      (await fs.readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/), "Chromium DevTools");
    const base = "http://127.0.0.1:" + port;
    const version = await (await fetch(base + "/json/version")).json();
    cdp = await connect(version.webSocketDebuggerUrl);
    const extensionId = await poll(async () => {
      const targets = await cdp.send("Target.getTargets");
      return targets.targetInfos.find(({ url }) =>
        /^chrome-extension:\/\/[a-p]{32}\/background\/service-worker\.js$/.test(url))?.url.split("/")[2];
    }, "Chromium packaged service worker");
    const targets = await cdp.send("Target.getTargets");
    const workerId = targets.targetInfos.find(({ url }) =>
      url === "chrome-extension://" + extensionId + "/background/service-worker.js")?.targetId;
    worker = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + workerId);
    await poll(async () => (await worker.send("Runtime.evaluate", {
      expression: "Boolean(globalThis.chrome?.runtime?.onMessage?.hasListeners() && globalThis.chrome?.permissions?.onAdded?.hasListeners())",
      returnByValue: true
    })).result.value, "Packaged Chromium worker listeners");
    let { targetId } = await cdp.send("Target.createTarget", { url: "chrome-extension://" + extensionId + "/popup/popup.html" });
    page = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + targetId);
    const result = await poll(async () => {
      const data = await page.send("Runtime.evaluate", { expression: infoExpression, awaitPromise: true, returnByValue: true });
      if (data.exceptionDetails) throw new Error(JSON.stringify(data.exceptionDetails));
      return data.result.value?.config && data.result.value;
    }, "Chromium packaged popup");
    check(result);
    console.log(version.Browser + ": unpacked release ZIP loaded; popup/assets/service worker work; no initial host grants or injected scripts.");
    const setupTabId = await poll(async () =>
      (await cdp.send("Target.getTargets")).targetInfos.find(({url}) =>
        url === "chrome-extension://" + extensionId + "/popup/popup.html#setup")?.targetId,
    "Chromium automatic setup tab");
    layoutPage = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + setupTabId);
    for (const [width, height] of [[1912, 927], [360, 640]]) {
      await layoutPage.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await poll(async () => {
        const { result } = await layoutPage.send("Runtime.evaluate", {
          expression: "Boolean(document.body?.dataset.permissionPage) && getComputedStyle(document.body).backgroundRepeat === 'no-repeat' && document.body.getBoundingClientRect().height >= innerHeight && document.documentElement.scrollWidth <= innerWidth",
          returnByValue: true
        });
        return result.value;
      }, "Chromium permission layout at " + width + "×" + height);
    }
    await cdp.send("Target.closeTarget", { targetId: setupTabId });
    console.log("Chromium: fresh install opened setup without a grant; background fills the permission viewport without tiling at 1912×927 and 360×640.");
    if (fixture) {
      const evalIn = async (connection, expression, userGesture = false) => {
        const data = await connection.send("Runtime.evaluate", { expression, userGesture, awaitPromise: true, returnByValue: true });
        if (data.exceptionDetails) throw new Error(JSON.stringify(data.exceptionDetails));
        return data.result.value;
      };
      const localSetup = () => evalIn(page, "chrome.permissions.contains({origins:['http://*/*','https://*/*']})");
      assert.equal(await localSetup(), false);
      await evalIn(page, addRule(fixture.url), true).catch((error) => {
        if (!/closed/i.test(error.message)) throw error;
      });
      const permissionId = await poll(async () =>
        (await cdp.send("Target.getTargets")).targetInfos.find(({ url }) =>
          url.endsWith("#setup=" + encodeURIComponent(fixture.url)))?.targetId,
      "Chromium setup tab with pending rule");
      page.close();
      page = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + permissionId);
      assert.equal(await localSetup(), false);
      assert.equal(await evalIn(page, "chrome.storage.local.get('aniskipper.allowedSites').then(x=>Boolean(x['aniskipper.allowedSites']?.length))"), false);
      const settingsTab = await cdp.send("Target.createTarget", { url: "chrome://extensions" });
      settings = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + settingsTab.targetId);
      await poll(() => evalIn(settings, "Boolean(chrome.developerPrivate?.addHostPermission)"), "Chromium extension settings");
      // Chromium headless cannot accept native prompt chrome. Seed its optional browser
      // grants in this disposable profile before the real app approval-button click.
      for (const host of ["http://*/*", "https://*/*"]) {
        await evalIn(settings, "chrome.developerPrivate.addHostPermission(" + JSON.stringify(extensionId) + ", " + JSON.stringify(host) + ")");
      }
      await cdp.send("Target.activateTarget", { targetId: permissionId });
      const point = await poll(() => evalIn(page, "(() => {const e=document.querySelector('#permissionAccept'); if (!e || e.disabled) return false; const r=e.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()"), "Chromium permission confirmation button");
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point[0], y: point[1], button: "left", clickCount: 1 });
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point[0], y: point[1], button: "left", clickCount: 1 });
      try {
        assert.deepEqual(await poll(() => evalIn(page, registration), "Chromium optional site registration"), [permissionPattern]);
        assert.equal(await localSetup(), true);
      } catch (error) {
        console.error("Chromium setup after click:", await evalIn(page, "(async () => ({status:document.querySelector('#permissionStatus').textContent,permissions:await chrome.permissions.getAll(),storage:await chrome.storage.local.get(null)}))()"));
        throw error;
      }
      await cdp.send("Target.closeTarget", { targetId: permissionId });
      page.close();
      ({ targetId } = await cdp.send("Target.createTarget", { url: "chrome-extension://" + extensionId + "/popup/popup.html" }));
      page = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + targetId);
      await poll(() => evalIn(page, "Boolean(document.querySelector('#skipSeconds')?.value)"), "Chromium popup after setup");
      const secondRule = fixture.embedRule ?? new URL("/second-local-rule", fixture.url).href;
      await evalIn(page, addRule(secondRule), true);
      await poll(() => evalIn(page, "chrome.storage.local.get('aniskipper.allowedSites').then(x=>x['aniskipper.allowedSites']?.includes(" + JSON.stringify(secondRule) + "))"), "Chromium direct second rule");
      assert.equal((await cdp.send("Target.getTargets")).targetInfos.some(({url}) => /#setup(?:=|$)/.test(url)), false);
      console.log("Chromium: one-time setup saved the pending rule; a second rule saved without another setup.");
      const fixtureTab = await cdp.send("Target.createTarget", { url: fixture.url });
      video = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + fixtureTab.targetId);
      const mouse = (type, x, y, args = {}) => video.send("Input.dispatchMouseEvent", { type, x, y, ...args });
      await poll(() => evalIn(video, "document.querySelector('video')?.readyState >= 2"), "Chromium local playback");
      await mouse("mouseMoved", 100, 100);
      const [x, y] = await poll(() => evalIn(video, buttonCenter), "Chromium in-player control");
      await mouse("mouseMoved", x, y);
      await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
      await mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
      const after = await poll(async () => {
        const value = await evalIn(video, currentTime);
        return value > 0.5 && value;
      }, "Chromium actual seek");
      console.log("Chromium: browser-granted host, popup allowlist, dynamic injection and trusted in-player click seek (" + after.toFixed(2) + " s) passed.");
      await evalIn(video, "document.querySelector('video').currentTime = 0");
      await poll(() => evalIn(video, "document.querySelector('video').readyState >= 2 && document.querySelector('video').currentTime < 0.1"), "Chromium playback reset");
      const opened = await worker.send("Runtime.evaluate", { expression: "chrome.action.openPopup()", awaitPromise: true });
      if (opened.exceptionDetails) throw new Error(JSON.stringify(opened.exceptionDetails));
      const popupId = await poll(async () => {
        const { targetInfos } = await cdp.send("Target.getTargets");
        return targetInfos.find(({ url, targetId: id }) => url.endsWith("/popup/popup.html") && id !== targetId)?.targetId;
      }, "Chromium native action popup target", 3000);
      popup = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + popupId);
      await poll(() => evalIn(popup, "document.querySelector('#skipNow') && !document.querySelector('#skipNow').disabled && Boolean(document.querySelector('#status')?.textContent?.trim())"), "Native Chromium popup ready");
      const status = await evalIn(popup, "document.querySelector('#status').textContent");
      await evalIn(popup, "document.querySelector('#skipNow').click(); true", true);
      const afterPopup = await poll(async () => {
        const value = await evalIn(video, currentTime);
        return value > 0.5 && value;
      }, "Chromium native popup actual seek");
      console.log("Chromium: native toolbar popup '" + status + "' and Skip Now real seek (" + afterPopup.toFixed(2) + " s) passed.");
    }
    if (process.env.ANISKIPPER_SCREENSHOT) {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await page.send("Runtime.evaluate", {
        expression: "document.querySelector('#settingsView').style.cssText = 'max-width: 364px; margin: 20px auto' "
      });
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      await fs.writeFile(resolve(process.env.ANISKIPPER_SCREENSHOT), Buffer.from(data, "base64"));
    }
  } catch (error) {
    console.error(browser.log().slice(-4000));
    throw error;
  } finally {
    page?.close();
    worker?.close();
    settings?.close();
    video?.close();
    popup?.close();
    layoutPage?.close();
    cdp?.close();
    await stop(browser);
  }
}

(async () => {
  const tempRoot = resolve(tmpdir());
  const workspace = await fs.mkdtemp(join(tempRoot, "aniskipper-browser-smoke-"));
  assert.equal(dirname(workspace), tempRoot);
  assert(basename(workspace).startsWith("aniskipper-browser-smoke-"));
  let fixture;
  try {
    fixture = await localVideo();
    const result = await Promise.allSettled([firefox(workspace, fixture), chromium(workspace, fixture)]);
    for (const browser of result) {
      if (browser.status === "rejected") {
        console.error(browser.reason);
        process.exitCode = 1;
      }
    }
  } finally {
    fixture?.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });