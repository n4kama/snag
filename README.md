# Snag

Search [7TV](https://7tv.app) emotes and copy or share them as real image files,
not links, for use in chat apps even without 7TV integration.

- **[`public/`](public/)** — the Snag web app for iOS and the browser. Add it
  to your Home Screen and it behaves like a native app. **Live:**
  <https://snag.nakama.mov>
- **[`seventv-search/`](seventv-search/)** — the macOS side, as the
  [7TV Emotes Search](https://raycast.com/Paranjayy/seventv-search) Raycast
  extension. A hotkey pops the picker over whatever chat you are in, and Enter
  pastes the emote into the message box.

## Why

7TV's own site is built for desktop chat. On a phone, getting an emote into a
conversation means long-pressing an image, saving to Photos, then attaching it.
Snag is a search box and a grid: tap an emote to copy or share it.


## The web app

A static app served from `public/`: `index.html` handles browser interactions,
and `snag.js` handles the 7TV query and file choice. No backend, no build step,
no runtime CDN imports, no tracking. The optional Teams GIF worker loads a
local, pinned, bundled GIF codec; see [`public/vendor/README.md`](public/vendor/README.md).

It talks to the API directly from the browser — both
`api.7tv.app` and `cdn.7tv.app` send permissive CORS headers, so no proxy is needed.

### Formats and the animation caveat

The settings gear at the top right opens the **Original** (the default) / **Teams GIF**
menu, and the mode is remembered locally. Teams hides the size control and uses
the highest available source resolution for all outputs.

Static emotes still copy as PNG in either mode, without upscaling. Original keeps
the selected size and its usual fallbacks. Teams checks sizes from 4x down to 1x,
preferring PNG over WebP only at the same size: a 4x WebP beats a 2x PNG. When WebP
is selected, the browser converts it to PNG at the source's natural dimensions.

**Original** keeps the usual format and size selection.
It attempts to copy an animated emote's native GIF via the async Clipboard API.
**WebKit rejects `image/gif` on the clipboard.** The app remembers a GIF refusal
only with affirmative unsupported-format evidence. Generic permission, activation
or data errors display a failure without changing the remembered capability.
A confirmed refusal uses native file sharing where available. The share
sheet hands a real `File` to the OS, bypassing the clipboard. If the emote has
no native GIF, or the browser supports neither GIF clipboard writes nor file
sharing, the app falls back to a static image, converting WebP to PNG with a
canvas when needed. This fallback loses the animation; after a first confirmed
clipboard refusal without file sharing, another tap copies the static image.

For animated emotes, **Teams** selects the highest available native GIF size
(4x down to 1x). It only enlarges GIFs whose shorter side is
below 180px, scaling both sides proportionally with integer rounding so the
shorter side reaches 180px. It never shrinks, crops, pads or flattens the
animation. GIFs already large enough are validated and shared unchanged.
The 180px choice was motivated by the observed `NOOO` result in the tested
Teams client, not by a universal Teams requirement. Files can be larger.

Animated emotes in Teams mode use **native file sharing only**, not the clipboard
or a static fallback. Missing native GIFs, unavailable file sharing and preparation failures
are reported as errors. Safari may need a second tap after preparation
(`Ready - tap again`) to share within a fresh user gesture. Prepared files are
cached by mode and source URL, with at most four files kept in memory.

Every image download for copy/share in either mode, including static PNG/WebP,
has a 10-second deadline covering fetch and body consumption. Teams GIF preparation adds a
separate 10-second worker deadline. There is no end-to-end copy/share deadline.

These byte, pixel and frame limits apply only to animated GIFs in Teams mode:

- 8 MiB input and 8 MiB output.
- Source and target sides at most 1024px, and at most 500 frames.
- `(source canvas area + target canvas area) * frame count <= 32,000,000` pixels
  of decoded work, even when no enlargement is needed.

Unsupported graphic-control or application metadata produces an error instead
of silently changing playback. Loop metadata using `NETSCAPE2.0` or
`ANIMEXTS1.0` is supported; comments may be omitted when re-encoding. Resizing
preserves frame delays, loop counts, palettes, transparency and disposal effects.

Results come 60 at a time; **Load more** appends the next page and the status
line tracks how many of the total you have. The API rejects `page > 100`, so the
button disappears at 6000 results, or earlier when the results run out.

Size (1x–4x) is togglable in Original and persists locally for GIFs and static
images. Teams hides the control without changing the remembered size; returning
to Original restores it. 2x is the default; 4x is noticeably heavier (GIGACHAD is
83 KB at 1x and 1.2 MB at 4x).

## The Raycast extension

Snag's Raycast extension was declined by the Store as a duplicate of
7TV Emotes Search, so its features went into that extension instead:
GIF and PNG pasting, the size selector and the grid size. It is now maintained
in [`seventv-search/`](seventv-search/), which also searches BetterTTV and
FrankerFaceZ. Raycast pastes a real file, so none of the web app's clipboard
workarounds apply there.

Publishing: `ray login`, then `npx ray publish` from `seventv-search/`. It
forks `raycast/extensions`, pushes the fork branch `ext/seventv-search` and opens
the PR. Two things make it work from a subfolder:

- The CLI diffs against the local tag `__raycast_latest_publish_ext/seventv-search__`,
  which must exist.
- The fork clone at `~/.config/raycast/public-extensions-fork` keeps the previous
  PR's commits on `ext/seventv-search`. Reset that branch onto `upstream/main`
  before publishing, or they leak into the new PR.

## Development

There is no Raycast CLI to install: `ray` ships inside `@raycast/api`, so
`npm install` puts it at `seventv-search/node_modules/.bin/ray` and every recipe
below uses that copy. Nothing here needs to be installed globally.

```sh
just                 # list every recipe
just serve           # the web app on http://localhost:8000
just dev             # the Raycast extension, watching for changes
just test            # all web app tests, then the extension's tests
just build           # type-check and bundle the extension
just clean           # drop node_modules and build output
```

**HTTPS or localhost is mandatory for the web app** — the Clipboard API refuses
to run on an insecure origin, so opening `index.html` as a `file://` URL will
not work, and neither will a plain-http LAN address.

For web-only tests, with no extension install or commands, run:

```sh
node --test public/*.test.mjs
```

This runs the web selection, sharing and GIF-resize tests under Node, including
malformed GIF and resource-limit checks. `just test` also installs and tests
the extension, so it is not a web-only check.

Append `#selftest` to the URL for limited on-device checks: PNG type, signature
and size from the WebP-to-PNG converter, a few Original format-selection cases,
and a report of the detected or remembered GIF clipboard support and file-sharing
capability. It does not exercise Teams GIF selection, resizing, worker execution
or actual sharing, and does not verify how a Teams client receives or plays GIFs.

## Deployment

Pushing to `master` publishes `public/` to GitHub Pages via
[`.github/workflows/pages.yaml`](.github/workflows/pages.yaml). No API tokens or
secrets are involved — the workflow authenticates with its own OIDC identity.

Repository settings must have **Pages → Source → GitHub Actions** selected.

The custom domain lives in [`public/CNAME`](public/CNAME) so that it survives
each deploy, rather than only in the repository settings.

## Licence

MIT
