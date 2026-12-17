// node --test public/snag.test.mjs   (no test framework needed)
import { deepStrictEqual, match, notStrictEqual, strictEqual, throws } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { CDN, SIZES, PER_PAGE, MAX_PAGE, pickFile as pick } from "./snag.js";

const anim = { id: "a", name: "anim", animated: true, files: ["1x.webp", "1x.gif", "2x.webp", "2x.gif"] };
const stat = { id: "s", name: "stat", animated: false, files: ["1x.webp", "1x.png", "2x.webp", "2x.png"] };

test("animated emotes paste as GIF", () => strictEqual(pick(anim, "2x").ext, "gif"));
test("static emotes paste as PNG", () => strictEqual(pick(stat, "2x").ext, "png"));
test("requested size wins", () => strictEqual(pick(stat, "1x").size, "1x"));
test("missing size falls back", () => strictEqual(pick(anim, "4x").size, "1x"));
test("gifless animated falls back to webp", () => strictEqual(pick({ ...anim, files: ["2x.webp"] }, "2x").ext, "webp"));
test("url is built from the file the API listed", () =>
  strictEqual(pick(anim, "2x").url, "https://cdn.7tv.app/emote/a/2x.gif"));
test("no usable file throws", () => throws(() => pick({ ...anim, files: ["2x.avif"] }, "2x")));

test("Teams selects the largest actual native GIF, even after clipboard refusal", () => {
  for (const files of [[...anim.files, "4x.gif", "3x.gif"], [...anim.files, "4x.webp", "3x.gif"]]) {
    for (const size of SIZES) {
      const result = pick({ ...anim, files }, size, { mode: "teams", gif: false });
      strictEqual(result.file, files.includes("4x.gif") ? "4x.gif" : "3x.gif");
      strictEqual(result.url, CDN + anim.id + "/" + result.file);
    }
  }
});

test("static PNG selection respects Original size and uses the largest size in Teams", () => {
  for (const mode of ["original", "teams"]) {
    for (const gif of [true, false]) {
      for (const size of ["1x", "2x"])
        strictEqual(pick(stat, size, { mode, gif }).file, (mode === "teams" ? "2x" : size) + ".png");
    }
  }
});

test("Teams static selection ranks resolution first, preferring PNG only at the same size", () => {
  for (const [files, expected] of [
    [[...stat.files, "4x.webp", "3x.png"], "4x.webp"],
    [[...stat.files, "4x.webp", "4x.png"], "4x.png"],
    [["1x.webp", "3x.webp", "4x.avif"], "3x.webp"],
  ]) {
    for (const size of SIZES) {
      for (const gif of [true, false]) {
        const result = pick({ ...stat, files }, size, { mode: "teams", gif });
        strictEqual(result.file, expected);
        strictEqual(result.size, expected.split(".")[0]);
      }
    }
  }
});

test("Teams rejects animated emotes without an actual native GIF", () => {
  for (const files of [["2x.webp"], ["2x.png", "2x_static.gif"], ["2x.avif"]])
    throws(() => pick({ ...anim, files }, "2x", { mode: "teams" }), /requires a native GIF/);
});

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const inline = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
const source = inline.replace(/^import .* from ['"]\.\/snag\.js['"];\s*$/m, "");
const gifBytes = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
const png = new Blob([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], { type: "image/png" });
const response = url => new Response(url.endsWith(".gif") ? gifBytes : png, {
  headers: { "Content-Type": url.endsWith(".gif") ? "image/gif" : "image/png" },
});
const failure = (name, message = name) => Object.assign(new Error(message), { name });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Run the actual module (including settings handlers), replacing only browser boundaries.
function browser(options = {}) {
  const fetched = [], shared = [], writes = [], workers = [], converted = [], revoked = [], focused = [];
  const nodes = new Map(), timers = new Map(), listeners = new Map();
  let timerId = 0;
  function element() {
    const classes = new Set(), handlers = new Map();
    return {
      children: [], hidden: false, open: false, checked: false, textContent: "", attributes: {},
      classList: {
        add: value => classes.add(value), remove: value => classes.delete(value),
        contains: value => classes.has(value),
        toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value),
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      addEventListener(type, handler) { handlers.set(type, handler); },
      dispatchEvent(event) { handlers.get(event.type)(event); },
      querySelectorAll() { return [...this.children]; },
      contains(target) { return this === target || this.children.some(child => child.contains(target)); },
      focus() { focused.push(this); document.activeElement = this; },
      append(...children) {
        for (const child of children) {
          this.children.push(child);
          child.remove = () => this.children.splice(this.children.indexOf(child), 1);
        }
      },
      replaceChildren(...children) { this.children = children; },
    };
  }
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  node("busy").hidden = true;
  for (const [, id, value] of html.matchAll(/<input id="(mode-[^"]+)" type="radio" name="gif-mode" value="([^"]+)"/g)) {
    const radio = node(id);
    radio.value = value;
    node("gif-modes").append(radio);
  }
  node("settings-panel").append(node("gif-modes"), node("teams-note"));
  node("settings").append(node("settings-toggle"), node("settings-panel"));
  const document = {
    activeElement: null,
    addEventListener: (type, handler) => listeners.set(type, handler),
    getElementById: node,
    createElement: tag => tag === "canvas" ? {
      getContext: () => ({ drawImage() {} }),
      toBlob: callback => callback(options.nullPng ? null : png),
    } : element(),
  };
  const storage = new Proxy({ ...options.storage }, {
    set(target, key, value) { target[key] = String(value); return true; },
  });
  const navigator = {
    canShare: options.canShare ?? (() => true),
    share: options.unavailable ? undefined : args => {
      shared.push(args.files[0]);
      return options.share ? options.share(args) : Promise.resolve();
    },
    clipboard: { write: items => {
      writes.push(items);
      if (options.write) return options.write(items);
      return Promise.all(items.flatMap(item => Object.values(item.data))).then(blobs => {
        for (const blob of blobs)
          if (!(blob instanceof Blob)) throw new TypeError("Clipboard data is not a Blob");
      });
    } },
  };
  const app = runInNewContext(source + "\n;({ copy, gifCache, get gifClip() { return gifClip; } });", {
    CDN, SIZES, PER_PAGE, MAX_PAGE, pickFile: pick,
    searchEmotes: async () => ({ count: 0, items: [] }),
    File, Blob, Uint8Array, Error, AbortController, navigator, localStorage: storage,
    location: { hash: "" },
    setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, init) => { fetched.push(url); return (options.fetch ?? response)(url, init); },
    ClipboardItem: class {
      static supports = options.supports;
      constructor(data) { this.data = data; }
    },
    Worker: class {
      constructor(url, init) { this.url = url; this.init = init; workers.push(this); }
      postMessage(bytes, transfer) {
        this.bytes = bytes;
        this.transfer = transfer;
        queueMicrotask(() => options.worker ? options.worker(this, bytes) : this.onmessage({ data: { bytes } }));
      }
      terminate() { this.terminated = true; }
    },
    Image: class {
      naturalWidth = 1;
      naturalHeight = 1;
      decode() { return options.decode ? options.decode() : Promise.resolve(); }
    },
    URL: {
      createObjectURL: blob => { converted.push(blob); return "blob:test"; },
      revokeObjectURL: url => revoked.push(url),
    },
    document,
  });
  return Object.assign(app, {
    fetched, shared, writes, workers, converted, revoked, focused, storage, timers, node, document, tile: element(),
    select: (id, label) => node(id).children.find(button => button.textContent === label).onclick(),
    selectMode: value => {
      for (const radio of node("gif-modes").children) radio.checked = radio.value === value;
      const radio = node("mode-" + value);
      radio.focus();
      radio.onchange({ target: radio });
    },
    dispatch: (type, event) => listeners.get(type)(event),
  });
}

function visibleError(app, expected) {
  match(app.node("toast").textContent, expected);
  strictEqual(app.node("toast").classList.contains("bad"), true);
  strictEqual(app.node("busy").hidden, true);
}

test("GIF mode defaults to Original, restores Teams, and remembers radio changes", () => {
  for (const remembered of [undefined, "invalid", "original", "teams"]) {
    const app = browser({ storage: remembered === undefined ? {} : { gifMode: remembered } });
    const selected = () => app.node("gif-modes").children.filter(radio => radio.checked).map(radio => radio.value);
    deepStrictEqual(selected(), [remembered === "teams" ? "teams" : "original"]);
    strictEqual(app.node("sizes").hidden, remembered === "teams");
    strictEqual(app.storage.gifMode, remembered, "initialization must not rewrite the stored preference");
    strictEqual(app.node("settings").open, false);
    app.selectMode("teams");
    strictEqual(app.storage.gifMode, "teams");
    deepStrictEqual(selected(), ["teams"]);
    strictEqual(app.node("sizes").hidden, true);
    app.selectMode("original");
    strictEqual(app.storage.gifMode, "original");
    deepStrictEqual(selected(), ["original"]);
    strictEqual(app.node("sizes").hidden, false);
  }
});

test("Teams hides sizes without changing the remembered Original selection", () => {
  for (const remembered of [undefined, ...SIZES]) {
    const app = browser({ storage: remembered ? { size: remembered } : {} });
    const selected = () => app.node("sizes").children.find(button => button.attributes["aria-pressed"] === "true").textContent;
    deepStrictEqual(app.node("sizes").children.map(button => button.textContent), SIZES);
    strictEqual(selected(), remembered ?? "2x");
    for (const mode of ["teams", "original"]) {
      app.selectMode(mode);
      strictEqual(app.node("sizes").hidden, mode === "teams");
      strictEqual(app.storage.size, remembered);
      strictEqual(selected(), remembered ?? "2x");
    }
    app.select("sizes", "3x");
    app.selectMode("teams");
    app.selectMode("original");
    strictEqual(app.storage.size, "3x");
    strictEqual(selected(), "3x");
  }
});

test("settings uses a named native disclosure, grouped radios and explicitly hidden controls", () => {
  match(html, /<details id="settings">\s*<summary[^>]*aria-label="Settings">/);
  match(html, /<svg width="24" height="24"[^>]*aria-hidden="true" focusable="false">/);
  match(html, /<fieldset id="gif-modes">\s*<legend>Copy mode<\/legend>/);
  match(html, /<p id="teams-note">[^<]+<\/p>\s*<\/div>\s*<\/details>/);
  match(html, /#sizes\[hidden\],\s*#more\[hidden\]\s*\{\s*display:none;/);
  match(html, /#settings summary:focus-visible/);
});

test("radio changes keep settings open and preserve radio focus", () => {
  const app = browser();
  app.node("settings").open = true;
  for (const mode of ["teams", "original"]) {
    app.selectMode(mode);
    strictEqual(app.node("settings").open, true);
    strictEqual(app.document.activeElement, app.node("mode-" + mode));
  }
});

test("Escape closes settings and returns focus only when the disclosure is open", () => {
  const app = browser();
  let prevented = 0;
  const escape = { key: "Escape", preventDefault: () => prevented++ };
  app.node("settings").open = true;
  app.selectMode("teams");
  app.dispatch("keydown", { key: "ArrowUp" });
  strictEqual(app.node("settings").open, true);
  strictEqual(app.document.activeElement, app.node("mode-teams"));
  app.dispatch("keydown", escape);
  strictEqual(app.node("settings").open, false);
  strictEqual(app.document.activeElement, app.node("settings-toggle"));
  strictEqual(prevented, 1);
  app.node("q").focus();
  app.dispatch("keydown", escape);
  strictEqual(app.document.activeElement, app.node("q"));
  strictEqual(prevented, 1);
});

test("inside clicks keep settings open; outside clicks close without moving focus", () => {
  const app = browser();
  app.node("settings").open = true;
  app.selectMode("teams");
  for (const id of ["settings", "settings-toggle", "settings-panel", "mode-teams", "teams-note"]) {
    app.dispatch("click", { target: app.node(id) });
    strictEqual(app.node("settings").open, true);
  }
  app.node("q").focus();
  app.dispatch("click", { target: app.node("q") });
  strictEqual(app.node("settings").open, false);
  strictEqual(app.document.activeElement, app.node("q"));
  app.node("settings").open = true;
  app.selectMode("original");
  app.dispatch("click", { target: app.tile });
  strictEqual(app.node("settings").open, false);
  strictEqual(app.document.activeElement, app.node("mode-original"), "non-focusable outside clicks must not focus the summary");
});

test("focusout keeps settings open within the disclosure and closes outside or on lost focus without stealing focus", () => {
  const app = browser();
  for (const [relatedTarget, open] of [
    [app.node("mode-original"), true],
    [app.node("mode-teams"), true],
    [app.node("settings-toggle"), true],
    [app.node("sizes").children[0], false],
    [app.node("q"), false],
    [null, false],
  ]) {
    app.node("settings").open = true;
    app.document.activeElement = relatedTarget;
    app.node("settings").dispatchEvent({ type: "focusout", relatedTarget });
    strictEqual(app.node("settings").open, open);
    strictEqual(app.document.activeElement, relatedTarget);
    strictEqual(app.focused.length, 0, "focusout must not call focus()");
  }
});

test("copy caches by actual URL and mode, and cached sharing runs before copy returns", async () => {
  const app = browser({ storage: { gifClip: "false" } });
  await app.copy(anim, app.tile);
  app.select("sizes", "1x");
  await app.copy(anim, app.tile);
  app.select("sizes", "4x");
  const fallback = app.copy(anim, app.tile);
  strictEqual(app.shared.length, 3, "same resolved URL must share in the current call stack");
  await fallback;
  strictEqual(app.shared[2], app.shared[1]);
  app.select("sizes", "2x");
  const retry = app.copy(anim, app.tile);
  strictEqual(app.shared.length, 4);
  await retry;
  strictEqual(app.shared[3], app.shared[0]);

  app.selectMode("teams");
  await app.copy(anim, app.tile);
  const teamsRetry = app.copy(anim, app.tile);
  strictEqual(app.shared.length, 6);
  await teamsRetry;
  strictEqual(app.shared[5], app.shared[4]);
  notStrictEqual(app.shared[4], app.shared[0], "same URL in different modes must not reuse a File");
  deepStrictEqual(app.fetched, [pick(anim, "2x").url, pick(anim, "1x").url, pick(anim, "2x").url]);
  strictEqual(app.gifCache.size, 3);
  strictEqual(app.workers.length, 1);
  strictEqual(app.workers[0].url, "./gif-worker.js");
  strictEqual(app.workers[0].init.type, "module");
  strictEqual(app.workers[0].transfer[0], app.workers[0].bytes.buffer);
  strictEqual(app.workers[0].terminated, true);
  strictEqual(app.writes.length, 0);
  for (const file of app.shared) {
    strictEqual(file.type, "image/gif");
    strictEqual(file.name, "anim.gif");
    deepStrictEqual(new Uint8Array(await file.arrayBuffer()), gifBytes);
  }
});

test("the fifth prepared GIF evicts the oldest of four cached files", async () => {
  const app = browser({ storage: { gifClip: "false" } });
  const emotes = Array.from({ length: 5 }, (_, i) => ({ ...anim, id: String(i) }));
  for (const emote of emotes) await app.copy(emote, app.tile);
  strictEqual(app.gifCache.size, 4);
  strictEqual(app.gifCache.has("original:" + pick(emotes[0], "2x").url), false);
  const cached = app.copy(emotes[1], app.tile);
  strictEqual(app.shared.length, 6);
  strictEqual(app.shared[5], app.shared[1]);
  await cached;
  strictEqual(app.fetched.length, 5);
  await app.copy(emotes[0], app.tile);
  strictEqual(app.fetched.length, 6);
  notStrictEqual(app.shared[6], app.shared[0]);
  strictEqual(app.gifCache.size, 4);
});

test("Teams bypasses the clipboard regardless of remembered GIF support", async () => {
  for (const gifClip of [undefined, "true", "false"]) {
    const storage = { gifMode: "teams", ...(gifClip === undefined ? {} : { gifClip }) };
    const app = browser({ storage });
    await app.copy({ ...anim, files: [...anim.files, "3x.gif", "4x.webp"] }, app.tile);
    deepStrictEqual(app.fetched, [CDN + "a/3x.gif"]);
    strictEqual(app.writes.length, 0);
    strictEqual(app.shared.length, 1);
    strictEqual(app.storage.gifClip, gifClip);
  }
});

test("static images copy the chosen PNG in Original and the largest PNG in Teams", async () => {
  for (const gifMode of ["original", "teams"]) {
    const app = browser({ storage: { gifMode, size: "1x" } });
    await app.copy(stat, app.tile);
    deepStrictEqual(app.fetched, [CDN + "s/" + (gifMode === "teams" ? "2x" : "1x") + ".png"]);
    match(app.node("toast").textContent, gifMode === "teams" ? /Copied PNG 2x/ : /Copied PNG 1x/);
    strictEqual(app.storage.size, "1x");
    strictEqual((await app.writes[0][0].data["image/png"]).type, "image/png");
    strictEqual(app.shared.length, 0);
    strictEqual(app.workers.length, 0);
    strictEqual(app.converted.length, 0);
    strictEqual(app.storage.gifClip, undefined);
  }
});

test("Teams copies the highest static resolution and captures its actual size before awaiting", async () => {
  for (const ext of ["png", "webp"]) {
    const download = deferred();
    const app = browser({ storage: { gifMode: "teams", size: "1x" }, fetch: () => download.promise });
    const copying = app.copy({ ...stat, files: [...stat.files, "3x.png", "4x." + ext] }, app.tile);
    strictEqual(app.writes.length, 1, "clipboard.write must start in the tap call stack");
    deepStrictEqual(app.fetched, [CDN + "s/4x." + ext]);
    strictEqual(app.storage.size, "1x");
    app.selectMode("original");
    app.select("sizes", "3x");
    download.resolve(response(CDN + "s/4x." + ext));
    await copying;
    match(app.node("toast").textContent, /Copied PNG 4x/);
    strictEqual((await app.writes[0][0].data["image/png"]).type, "image/png");
    strictEqual(app.converted.length, ext === "webp" ? 1 : 0);
    deepStrictEqual(app.revoked, ext === "webp" ? ["blob:test"] : []);
    strictEqual(app.storage.size, "3x");
    strictEqual(app.shared.length, 0);
    strictEqual(app.workers.length, 0);
    strictEqual(app.storage.gifClip, undefined);
  }
});

test("Original fallback toast reports the actual file size rather than the requested size", async () => {
  const app = browser({ storage: { size: "4x" } });
  await app.copy(stat, app.tile);
  deepStrictEqual(app.fetched, [CDN + "s/1x.png"]);
  match(app.node("toast").textContent, /Copied PNG 1x/);
  strictEqual(app.storage.size, "4x");
});

test("Teams reports unavailable sharing or a missing native GIF without clipboard fallback", async () => {
  for (const options of [{ unavailable: true }, { canShare: () => false }, {}]) {
    const app = browser({ ...options, storage: { gifMode: "teams" } });
    await app.copy(Object.keys(options).length ? anim : { ...anim, files: ["2x.webp"] }, app.tile);
    visibleError(app, Object.keys(options).length ? /sharing is unavailable/ : /requires a native GIF/);
    strictEqual(app.fetched.length, 0);
    strictEqual(app.writes.length, 0);
    strictEqual(app.shared.length, 0);
    strictEqual(app.storage.gifClip, undefined);
  }
});

test("pending download and clipboard fallback retain the tapped URL and mode", async () => {
  const download = deferred(), clipboard = deferred(), writeStarted = deferred();
  const app = browser({
    fetch: url => app.fetched.length === 1 ? download.promise : response(url),
    write: () => { writeStarted.resolve(); return clipboard.promise; },
  });
  const copying = app.copy(anim, app.tile);
  await writeStarted.promise;
  strictEqual(app.node("busy").hidden, false);
  app.select("sizes", "1x");
  app.selectMode("teams");
  clipboard.reject(failure("NotSupportedError", "GIF refused"));
  await Promise.resolve();
  strictEqual(app.storage.gifClip, undefined, "do not learn refusal until the download succeeds");
  download.resolve(response(pick(anim, "2x").url));
  await copying;
  deepStrictEqual(app.fetched, [pick(anim, "2x").url, pick(anim, "2x").url]);
  strictEqual(app.workers.length, 0, "the original tap must not become a Teams conversion");
  strictEqual(app.gifCache.has("original:" + pick(anim, "2x").url), true);
  strictEqual(app.shared.length, 1);
  strictEqual(app.storage.gifClip, "false");
  app.selectMode("original");
  app.select("sizes", "2x");
  const retry = app.copy(anim, app.tile);
  strictEqual(app.shared.length, 2);
  await retry;
  strictEqual(app.shared[1], app.shared[0]);
});

test("Teams preparation keeps its captured URL and mode when settings change during download", async () => {
  const download = deferred();
  const app = browser({ storage: { gifMode: "teams" }, fetch: () => download.promise });
  const copying = app.copy(anim, app.tile);
  app.selectMode("original");
  app.select("sizes", "1x");
  download.resolve(response(pick(anim, "2x").url));
  await copying;
  deepStrictEqual(app.fetched, [pick(anim, "2x").url]);
  strictEqual(app.workers.length, 1);
  strictEqual(app.gifCache.has("teams:" + pick(anim, "2x").url), true);
  strictEqual(app.shared.length, 1);
  strictEqual(app.writes.length, 0);
});

test("successful Original clipboard copy remembers GIF support and the tapped size", async () => {
  const download = deferred();
  const app = browser({ fetch: () => download.promise });
  const copying = app.copy(anim, app.tile);
  strictEqual(app.writes.length, 1, "clipboard.write must start in the tap call stack");
  app.select("sizes", "1x");
  download.resolve(response(pick(anim, "2x").url));
  await copying;
  match(app.node("toast").textContent, /Copied GIF 2x/);
  strictEqual(app.gifClip, true);
  strictEqual(app.storage.gifClip, "true");
  strictEqual(app.shared.length, 0);
});

test("Original GIF refusal without native sharing offers PNG on the next tap", async () => {
  const app = browser({ unavailable: true, write: async items => {
    if (items[0].data["image/gif"]) throw failure("NotSupportedError");
    await items[0].data["image/png"];
  } });
  await app.copy(anim, app.tile);
  visibleError(app, /Clipboard refuses GIF - tap again to copy PNG/);
  strictEqual(app.storage.gifClip, "false");
  await app.copy(anim, app.tile);
  deepStrictEqual(app.fetched, [pick(anim, "2x").url, CDN + "a/2x.webp"]);
  strictEqual(await app.writes[1][0].data["image/png"], png);
  strictEqual(app.converted.length, 1);
  strictEqual(app.shared.length, 0);
  match(app.node("toast").textContent, /Copied PNG/);
});

test("Original remembers affirmative GIF format refusals and shares the original file", async () => {
  for (const [error, supports] of [
    [failure("NotSupportedError")],
    [failure("NotAllowedError"), () => false],
    [failure("NotAllowedError", "Type image/gif not supported on write.")],
    [failure("DataError", "Unsupported clipboard format: image/gif")],
  ]) {
    const app = browser({ storage: { gifClip: "true" }, supports, write: async () => { throw error; } });
    await app.copy(anim, app.tile);
    strictEqual(app.gifClip, false);
    strictEqual(app.storage.gifClip, "false");
    strictEqual(app.shared.length, 1);
    strictEqual(app.workers.length, 0);
    deepStrictEqual(new Uint8Array(await app.shared[0].arrayBuffer()), gifBytes);
    strictEqual(app.node("busy").hidden, true);
  }
});

test("ambiguous GIF clipboard errors preserve support and retry GIF, not PNG", async () => {
  for (const gifClip of [undefined, "true"]) {
    for (const unavailable of [false, true]) {
      for (const [name, message] of [
        ["NotAllowedError", "Write permission denied"],
        ["NotAllowedError", "Document is not focused"],
        ["DataError", "Could not write image/gif data"],
        ["Error", "Clipboard is not supported"],
      ]) {
        let reject = true;
        const app = browser({ storage: gifClip === undefined ? {} : { gifClip }, unavailable,
          write: async items => {
            await items[0].data["image/gif"];
            if (reject) throw failure(name, message);
          } });
        await app.copy(anim, app.tile);
        visibleError(app, /^Copy failed:/);
        strictEqual(app.node("toast").textContent, "Copy failed: " + message);
        strictEqual(app.gifClip, gifClip === undefined ? null : true);
        strictEqual(app.storage.gifClip, gifClip);
        strictEqual(app.shared.length, 0);
        reject = false;
        await app.copy(anim, app.tile);
        deepStrictEqual(Object.keys(app.writes[1][0].data), ["image/gif"]);
        strictEqual(app.converted.length, 0);
        strictEqual(app.storage.gifClip, "true");
        match(app.node("toast").textContent, /Copied GIF/);
      }
    }
  }
});

for (const sharing of [false, true]) {
  for (const phase of ["fetch", "body"]) {
    test(`Original ${sharing ? "sharing" : "clipboard"} ${phase} timeout releases busy for Teams`,
      { timeout: 1000 }, async () => {
        const started = deferred();
        const gifClip = sharing ? "false" : "true";
        const app = browser({ storage: { gifClip }, fetch: (url, { signal } = {}) => {
          if (app.fetched.length > 1) return response(url);
          const stall = () => new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            started.resolve(signal);
          });
          return phase === "fetch" ? stall() : { ok: true, blob: stall };
        } });
        const copying = app.copy(anim, app.tile);
        const signal = await started.promise;
        strictEqual(app.node("busy").hidden, false);
        app.selectMode("teams");
        await app.copy(anim, app.tile);
        strictEqual(app.fetched.length, 1, "Teams must wait for the Original download");
        const deadlines = [...app.timers.values()].filter(timer => timer.delay === 10000);
        strictEqual(deadlines.length, 1, "the deadline must remain active through body reading");
        deadlines[0].fn();
        await copying;
        strictEqual(signal.aborted, true);
        visibleError(app, /(?:Copy failed|GIF preparation failed): Image download timed out/);
        strictEqual(app.storage.gifClip, gifClip);
        strictEqual(app.gifCache.size, 0);
        strictEqual([...app.timers.values()].some(timer => timer.delay === 10000), false);
        await app.copy(anim, app.tile);
        strictEqual(app.fetched.length, 2);
        strictEqual(app.workers.length, 1);
        strictEqual(app.shared.length, 1);
        deepStrictEqual(new Uint8Array(await app.shared[0].arrayBuffer()), gifBytes);
        strictEqual(app.node("busy").hidden, true);
        strictEqual([...app.timers.values()].some(timer => timer.delay === 10000), false);
      });
  }
}

test("download failures never teach a GIF clipboard refusal, even if write rejects first", async t => {
  for (const rejectWrite of [false, true]) {
    for (const kind of ["network", "HTTP", "body"]) {
      await t.test(`${kind}, clipboard ${rejectWrite ? "rejects" : "accepts"} early`, async () => {
        const download = deferred();
        const app = browser({ storage: { gifClip: "true" }, fetch: () => download.promise,
          write: async () => { if (rejectWrite) throw failure("NotSupportedError"); } });
        const copying = app.copy(anim, app.tile);
        await Promise.resolve();
        strictEqual(app.storage.gifClip, "true");
        if (kind === "network") download.reject(new Error("offline"));
        else if (kind === "HTTP") download.resolve(new Response(null, { status: 503 }));
        else download.resolve({ ok: true, blob: async () => { throw new Error("body failed"); } });
        await copying;
        visibleError(app, /Copy failed: (offline|HTTP 503|body failed)/);
        strictEqual(app.gifClip, true);
        strictEqual(app.storage.gifClip, "true");
        strictEqual(app.shared.length, 0);
        strictEqual(app.gifCache.size, 0);
        strictEqual([...app.timers.values()].some(timer => timer.delay === 10000), false);
      });
    }
  }
});

test("Teams network, worker and conversion failures stay visible without learning GIF refusal", async t => {
  const cases = [
    ["network", { fetch: async () => { throw new Error("offline"); } }, /offline/],
    ["HTTP", { fetch: async () => new Response(null, { status: 503 }) }, /HTTP 503/],
    ["signature", { fetch: async () => new Response("not a GIF") }, /Invalid GIF signature/],
    ["conversion", { worker: w => w.onmessage({ data: { error: "bad frame" } }) }, /bad frame/],
    ["worker crash", { worker: w => w.onerror({ message: "worker crashed" }) }, /worker crashed/],
    ["worker message", { worker: w => w.onmessageerror() }, /Could not read GIF worker response/],
    ["invalid result", { worker: w => w.onmessage({ data: { bytes: new Uint8Array() } }) }, /Invalid GIF worker response/],
  ];
  for (const [name, options, expected] of cases) {
    await t.test(name, async () => {
      const app = browser({ ...options, storage: { gifMode: "teams", gifClip: "true" } });
      await app.copy(anim, app.tile);
      visibleError(app, expected);
      match(app.node("toast").textContent, /GIF preparation failed:/);
      strictEqual(app.gifClip, true);
      strictEqual(app.storage.gifClip, "true");
      strictEqual(app.writes.length, 0);
      strictEqual(app.shared.length, 0);
      strictEqual(app.gifCache.size, 0);
      for (const worker of app.workers) strictEqual(worker.terminated, true);
      strictEqual([...app.timers.values()].some(timer => timer.delay === 10000), false);
    });
  }
});

test("PNG conversion failures are visible and do not change GIF clipboard support", async () => {
  for (const options of [{ decode: async () => { throw new Error("decode failed"); } }, { nullPng: true }]) {
    const app = browser({ ...options, storage: { gifClip: "true" } });
    await app.copy({ ...anim, files: ["2x.webp"] }, app.tile);
    visibleError(app, /Copy failed: (decode failed|Clipboard data is not a Blob)/);
    strictEqual(app.gifClip, true);
    strictEqual(app.storage.gifClip, "true");
    strictEqual(app.shared.length, 0);
    deepStrictEqual(app.revoked, ["blob:test"]);
  }
});

test("share cancellation is silent; only an uncached NotAllowedError offers a retap", async t => {
  for (const gifMode of ["original", "teams"]) {
    for (const name of ["AbortError", "NotAllowedError", "DataError"]) {
      for (const cached of [false, true]) {
        await t.test(`${gifMode}, ${name}, ${cached ? "cached" : "downloaded"}`, async () => {
          let rejectShare = !cached;
          const app = browser({ storage: { gifMode, gifClip: "false" }, share: async () => {
            if (rejectShare) throw failure(name, "native share rejected");
          } });
          if (cached) await app.copy(anim, app.tile);
          app.node("toast").textContent = "unchanged";
          rejectShare = true;
          const copying = app.copy(anim, app.tile);
          strictEqual(app.shared.length, cached ? 2 : 0);
          await copying;
          if (name === "AbortError") {
            strictEqual(app.node("toast").textContent, cached ? "unchanged" : gifMode === "teams" ? "Preparing Teams GIF..." : "Fetching GIF...");
            strictEqual(app.node("toast").classList.contains("bad"), false);
          } else if (name === "NotAllowedError" && !cached) {
            strictEqual(app.node("toast").textContent, "Ready - tap again");
            strictEqual(app.node("toast").classList.contains("bad"), false);
          } else visibleError(app, /Share failed: native share rejected/);
          strictEqual(app.node("busy").hidden, true);
          strictEqual(app.gifCache.size, 1);
          strictEqual(app.fetched.length, 1);
          strictEqual(app.writes.length, 0);
          strictEqual(app.storage.gifClip, "false");
        });
      }
    }
  }
});

test("a prepared GIF that canShare rejects reports an error, not a retap prompt", async () => {
  const app = browser({ storage: { gifMode: "teams" }, canShare: ({ files }) => files[0].size === 0 });
  await app.copy(anim, app.tile);
  visibleError(app, /Share failed: This GIF cannot be shared natively/);
  strictEqual(app.shared.length, 0);
  strictEqual(app.storage.gifClip, undefined);
});

test("gifless Original fallback converts to PNG and never invents or shares a GIF", async () => {
  for (const refused of [false, true]) {
    const app = browser({ storage: { gifClip: "false" }, ...(refused ? {
      write: async () => { throw failure("NotAllowedError", "PNG refused"); },
    } : {}) });
    await app.copy({ ...anim, files: ["2x.webp"] }, app.tile);
    deepStrictEqual(app.fetched, [CDN + "a/2x.webp"]);
    deepStrictEqual(Object.keys(app.writes[0][0].data), ["image/png"]);
    strictEqual(await app.writes[0][0].data["image/png"], png);
    strictEqual(app.shared.length, 0);
    strictEqual(app.workers.length, 0);
    strictEqual(app.gifCache.size, 0);
    strictEqual(app.converted.length, 1);
    if (refused) visibleError(app, /Copy failed: PNG refused/);
    else match(app.node("toast").textContent, /Copied PNG/);
  }
});
