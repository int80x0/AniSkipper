const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../background/site-access.js"), "utf8");

function harness(initialRules, initialGrants) {
  let rules = initialRules;
  const grants = new Set(initialGrants);
  const event = () => ({ listener: null, addListener(listener) { this.listener = listener; } });
  const onMessage = event();
  const onRemoved = event();
  const onChanged = event();
  let registered;
  const actions = [];
  const notifications = [];
  const opened = [];
  const onInstalled = event();
  const browser = {
    runtime: { onInstalled, onStartup: event(), onMessage, getURL(path) { return "moz-extension://fixture/" + path; } },
    permissions: {
      onAdded: event(), onRemoved,
      async contains({ origins }) { return origins.every((pattern) => grants.has(pattern)); }
    },
    storage: { local: { async get(key) { return { [key]: rules }; } }, onChanged },
    tabs: {
      async create(details) { opened.push(JSON.stringify(details)); },
      async query() { return [{ id: 1 }, { id: 2 }]; },
      async sendMessage(id, message) { notifications.push([id, message.type]); }
    },
    scripting: {
      async getRegisteredContentScripts() { return registered ? [registered] : []; },
      async registerContentScripts([script]) { actions.push("register"); registered = script; },
      async updateContentScripts([script]) { actions.push("update"); registered = script; },
      async unregisterContentScripts() { actions.push("remove"); registered = undefined; }
    }
  };
  vm.runInNewContext(source, { URL, browser, console });
  return {
    actions, notifications, grants, onMessage, onRemoved, onChanged, opened, onInstalled,
    setRules(next) { rules = next; },
    matches() { return registered ? Array.from(registered.matches) : []; },
    async sync() {
      const result = await new Promise((resolve) => {
        assert.equal(onMessage.listener({ type: "ANISKIPPER_SYNC_SITE_ACCESS" }, {}, resolve), true);
      });
      assert.equal(result.ok, true);
    }
  };
}

test("registers only explicitly configured, browser-granted host patterns", async () => {
  const app = harness(
    ["https://example.test/a", "https://example.test/b", "http://example.test/c",
     "https://ungranted.test/", "file:///test.mp4", null, "not a URL"],
    ["https://example.test/*", "https://unconfigured.test/*"]
  );
  await app.sync();
  assert.deepEqual(app.matches(), ["https://example.test/*"]);
  assert.deepEqual(app.actions, ["register"]);
  await app.sync();
  assert.deepEqual(app.actions, ["register"]);
});

test("updates and removes registration after explicit rule removal or browser revocation", async () => {
  const app = harness(["https://example.test/", "https://frame.test/"],
    ["https://example.test/*", "https://frame.test/*"]);
  await app.sync();
  app.grants.delete("https://frame.test/*");
  app.onRemoved.listener();
  await app.sync();
  assert.deepEqual(app.matches(), ["https://example.test/*"]);
  assert.deepEqual(app.notifications, [[1, "ANISKIPPER_INVALIDATE_PERMISSION"], [2, "ANISKIPPER_INVALIDATE_PERMISSION"]]);
  app.setRules([]);
  app.onChanged.listener({ "aniskipper.allowedSites": {} }, "local");
  await app.sync();
  assert.deepEqual(app.matches(), []);
  assert.deepEqual(app.actions, ["register", "update", "remove"]);
});

test("webpage-frame callers cannot directly trigger registration", () => {
  const app = harness([], []);
  const result = app.onMessage.listener({ type: "ANISKIPPER_SYNC_SITE_ACCESS" }, { tab: { id: 1 } }, () => {
    assert.fail("frame caller unexpectedly received a response");
  });
  assert.equal(result, undefined);
  assert.deepEqual(app.actions, []);
});

test("fresh install opens the consent page once; an update does not open it", async () => {
  const app = harness([], []);
  app.onInstalled.listener({ reason: "update" });
  assert.deepEqual(app.opened, []);
  app.onInstalled.listener({ reason: "install" });
  assert.deepEqual(app.opened.map((entry) => JSON.parse(entry)), [
    { url: "moz-extension://fixture/popup/popup.html#setup", active: true }
  ]);
  assert.equal(app.grants.size, 0);
});

test("only the packaged permission page can request site registration from a tab", async () => {
  const app = harness([], []);
  const sender = { tab: { id: 8 }, url: "moz-extension://fixture/popup/popup.html#setup" };
  const reply = await new Promise((resolve) => {
    assert.equal(app.onMessage.listener({ type: "ANISKIPPER_SYNC_SITE_ACCESS" }, sender, resolve), true);
  });
  assert.equal(reply.ok, true);
});
