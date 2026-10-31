# Snag

Two independent projects in one repo:

- `public/` — the Snag web app, for iOS and the browser.
- `seventv-search/` — the 7TV Emotes Search Raycast extension, maintained here
  and published to the Raycast Store. Its own rules are in
  `seventv-search/AGENTS.md`.

They no longer share code and do not need to behave the same. A change to one is
not a change to the other.

## The web app

`public/snag.js` holds the 7TV query and the GIF/PNG and size selection.
`public/index.html` holds everything platform-specific: clipboard formats, the
share-sheet fallback, canvas conversion and the remembered GIF refusal.

Keep `snag.js` plain ES modules with JSDoc types and no imports: it runs unbuilt
in Safari and under Node for `public/snag.test.mjs`.

## The extension

Nothing in `seventv-search/` may import from above it: `ray publish` copies only
that directory into the Raycast monorepo, so a `../` import builds locally and
fails the store CI.

## Checks

- `just test` — the web app's selection rules under Node, then the extension's
  tests
- `#selftest` appended to the web app URL — the same rules on the real device,
  plus the converter
- `just build` — type-check and bundle the extension

The web app's checks are assert-based and dependency-free. Keep them that way.
