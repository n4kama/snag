// The 7TV query, and which file to fetch for an emote. Plain ES module with no build step:
// the web app imports it over HTTP and snag.test.mjs runs it under Node. Clipboard formats
// and conversion stay in index.html.

export const CDN = "https://cdn.7tv.app/emote/";
export const SIZES = ["1x", "2x", "3x", "4x"];
export const PER_PAGE = 60;
export const MAX_PAGE = 100; // the API rejects page > 100 outright

/** @typedef {{ id: string, name: string, animated: boolean, files: string[] }} Emote */

// Animated emotes ship gif+webp+avif and no png; static ship png+webp+avif and no gif.
// So resolve against the file list the API actually returned, never a guessed URL.
// gif:false uses the static path when the clipboard refuses GIF, except for animated Teams mode.
/** @param {Emote} e @param {string} size @param {{ gif?: boolean, mode?: 'original'|'teams' }} [opts] */
export function pickFile(e, size, opts) {
  const gif = !opts || opts.gif !== false;
  const order = [size, ...SIZES.filter((s) => s !== size)]; // preferred size, then fall back
  const near = (ext) => order.map((s) => s + "." + ext).find((n) => e.files.includes(n));

  const teamsGif = e.animated && opts?.mode === "teams";
  const file = opts?.mode === "teams"
    ? [...SIZES].reverse()
      .flatMap((s) => e.animated ? [s + ".gif"] : [s + ".png", s + ".webp"])
      .find((n) => e.files.includes(n))
    : (gif && e.animated && near("gif")) || near("png") || near("webp");
  if (!file && teamsGif) throw new Error(e.name + ": Teams mode requires a native GIF");
  if (!file) throw new Error(e.name + ": no usable file in " + e.files.join(", "));
  const [got, ext] = file.split(".");
  return { url: CDN + e.id + "/" + file, file, size: got, ext };
}

const QUERY =
  "query($q:String,$p:Int){emotes{search(query:$q,page:$p,perPage:" +
  PER_PAGE +
  ",sort:{sortBy:TOP_ALL_TIME,order:DESCENDING},filters:{exactMatch:false}){totalCount items{id defaultName flags{animated} images{url}}}}}";

/** @param {string} query @param {number} page @returns {Promise<{ count: number, items: Emote[] }>} */
export async function searchEmotes(query, page) {
  const r = await fetch("https://api.7tv.app/v4/gql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { q: query, p: page } }),
  }).then((r) => r.json());
  const d = r.data && r.data.emotes.search;
  if (!d) throw new Error((r.errors && r.errors[0].message) || "bad response");
  return {
    count: d.totalCount,
    items: d.items.map((/** @type {any} */ e) => ({
      id: e.id,
      name: e.defaultName,
      animated: e.flags.animated,
      // "2x.gif" from ".../emote/<id>/2x.gif"; "2x_static.png" never matches pickFile's names
      files: e.images.map((/** @type {{ url: string }} */ i) => i.url.slice(i.url.lastIndexOf("/") + 1)),
    })),
  };
}
