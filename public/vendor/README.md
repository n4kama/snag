# GIF Codec

`gif-codec.js` is a bundled ES module containing `gifuct-js` 2.1.2,
`js-binary-schema-parser` 2.0.3 and `omggif` 1.0.10 (MIT licenses).
Their source is unchanged. See `LICENSES.txt` for the upstream licenses.

Only the Teams GIF worker loads this asset. There is no runtime CDN import,
package install or application build step.

To reproduce the bundle in a temporary directory:

```sh
npm install --save-exact gifuct-js@2.1.2 js-binary-schema-parser@2.0.3 omggif@1.0.10
npm install --save-dev --save-exact esbuild@0.25.12
```

Use this entry module:

```js
export { parseGIF, decompressFrame } from 'gifuct-js';
export { GifWriter } from 'omggif';
```

Then run:

```sh
npx esbuild entry.js --bundle --format=esm --platform=browser --minify --legal-comments=inline --outfile=gif-codec.js
```

The decoder exposes palette indexes; the encoder supports positioned patches.
That lets Snag resize without flattening disposal effects, quantizing colors,
or losing transparency. Raw GIF delays are read from parsed metadata because
the decoder's convenience `delay` value substitutes 100 ms for zero.

Integrity checks live in `../gif-resize.js`, not in the unchanged upstream codec.
It validates GIF framing and metadata, normalizes image subblocks to avoid
fragment-memory overhead, then checks LZW code lengths before the permissive
decoder processes each frame. Truncated streams and invalid or cyclic dictionary
references are rejected. A narrow exception accepts old-width EOI at the final
dictionary-growth boundary when it exactly ends the stream, as required by pinned
`omggif` 1.0.10; the rest is validated normally.
