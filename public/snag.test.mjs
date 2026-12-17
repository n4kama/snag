// node --test public/snag.test.mjs   (no test framework needed)
import { deepStrictEqual, strictEqual, throws } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { pickFile as pick } from "./snag.js";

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

test("GIF sharing caches the selected file, not just the emote", async () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const source = html.match(/async function shareGif\(e\) \{[\s\S]*?\n\}/)[0];
  const fetched = [], shared = [];
  let size = "2x";
  const share = runInNewContext(`(${source})`, {
    File,
    gifCache: new Map(),
    pick: e => pick(e, size),
    grab: async url => { fetched.push(url); return url; },
    toast: () => {},
    navigator: { share: async ({ files }) => { shared.push(files[0]); } },
  });

  await share(anim);
  size = "1x";
  await share(anim);
  size = "4x";
  await share(anim); // Falls back to the same 1x file, so no new download.
  size = "2x";
  const retry = share(anim);
  strictEqual(shared.length, 4); // A cached share must stay inside the tap gesture.
  await retry;

  deepStrictEqual(fetched, [pick(anim, "2x").url, pick(anim, "1x").url]);
  strictEqual(await shared[0].text(), pick(anim, "2x").url);
  strictEqual(await shared[1].text(), pick(anim, "1x").url);
  strictEqual(shared[2], shared[1]);
  strictEqual(shared[3], shared[0]);
  strictEqual(shared[0].type, "image/gif");
  strictEqual(shared[0].name, "anim.gif");
});
