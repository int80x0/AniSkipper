/* Opt-in smoke test for real, installed Firefox and Chromium. Uses only Node built-ins,
 * PowerShell for extracting the Chromium ZIP, exact release artifacts and temporary profiles.
 * Optional ANISKIPPER_SMOKE_VIDEO takes a local seekable WebM fixture. Only the disposable
 * profiles receive a 127.0.0.1 site grant; this does not assert native consent-dialog UI.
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
const geckoId = "aniskipper@sunhaven.int80x0.xyz";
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
  "return {version: mf.version, mv: mf.manifest_version, title: document.querySelector('h1')?.textContent,",
  "logo: document.querySelector('.brand-logo')?.naturalWidth, style: getComputedStyle(document.querySelector('.card')).display,",
  "config: document.querySelector('#skipSeconds')?.value, background: api.extension?.getBackgroundPage?.()?.document.querySelector('script[src*=\"background.js\"]')?.src ?? null,",
  "hosts: permission.origins ?? [], registered: scripts.length};",
  "})()"
].join(" ");

function check(result) {
  assert.match(result.version, /^\d+\.\d+\.\d+$/);
  assert.equal(result.mv, 3);
  assert.equal(result.title, "AniSkipper");
  assert(result.logo > 0, "Packaged logo did not load");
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
  return { url: "http://127.0.0.1:" + server.address().port + "/clip.html", server };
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
    if (fixture) {
      await evaluate(context, "document.querySelector('#siteInput').value = " + JSON.stringify(fixture.url));
      const [x0, y0] = await evaluate(context, "(() => {const r=document.querySelector('#addSiteManual').getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()");
      await bidi.send("input.performActions", { context, actions: [{type:"pointer", id:"popup", parameters:{pointerType:"mouse"}, actions:[{type:"pointerMove", x:x0,y:y0,duration:0},{type:"pointerDown",button:0},{type:"pointerUp",button:0}]}] });
      try {
        assert.deepEqual(await poll(() => evaluate(context, registration), "Firefox optional site registration", 6000), [permissionPattern]);
      } catch (error) {
        console.error("Firefox popup after click:", await evaluate(context, "(async () => ({status:document.querySelector('#status').textContent, permissions:await browser.permissions.getAll(), storage:await browser.storage.local.get(null), scripts:await browser.scripting.getRegisteredContentScripts()}))()"));
        throw error;
      }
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
    const listeners = await worker.send("Runtime.evaluate", {
      expression: "chrome.runtime.onMessage.hasListeners() && chrome.permissions.onAdded.hasListeners()",
      returnByValue: true
    });
    assert.equal(listeners.result.value, true, "Packaged Chrome worker did not register its listeners: " + JSON.stringify(listeners));
    const { targetId } = await cdp.send("Target.createTarget", { url: "chrome-extension://" + extensionId + "/popup/popup.html" });
    page = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + targetId);
    const result = await poll(async () => {
      const data = await page.send("Runtime.evaluate", { expression: infoExpression, awaitPromise: true, returnByValue: true });
      if (data.exceptionDetails) throw new Error(JSON.stringify(data.exceptionDetails));
      return data.result.value?.config && data.result.value;
    }, "Chromium packaged popup");
    check(result);
    console.log(version.Browser + ": unpacked release ZIP loaded; popup/assets/service worker work; no initial host grants or injected scripts.");
    if (fixture) {
      const evalIn = async (connection, expression, userGesture = false) => {
        const data = await connection.send("Runtime.evaluate", { expression, userGesture, awaitPromise: true, returnByValue: true });
        if (data.exceptionDetails) throw new Error(JSON.stringify(data.exceptionDetails));
        return data.result.value;
      };
      const settingsTab = await cdp.send("Target.createTarget", { url: "chrome://extensions" });
      settings = await connect("ws://127.0.0.1:" + port + "/devtools/page/" + settingsTab.targetId);
      await poll(() => evalIn(settings, "Boolean(chrome.developerPrivate?.addHostPermission)"), "Chromium extension settings");
      await evalIn(settings, "chrome.developerPrivate.addHostPermission(" + JSON.stringify(extensionId) + ", " + JSON.stringify(permissionPattern) + ")");
      await evalIn(page, addRule(fixture.url), true);
      assert.deepEqual(await poll(() => evalIn(page, registration), "Chromium optional site registration"), [permissionPattern]);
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
        expression: "document.querySelector('.card').style.cssText = 'max-width: 364px; margin: 20px auto' "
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
    fixture?.server.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });