import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { GifWriter, parseGIF, decompressFrame } from './vendor/gif-codec.js';
import { resizeForTeams } from './gif-resize.js';

const palette = [0x102030, 0xff0000, 0x00ff00, 0x0000ff];
function fixture(width, height, frames, options = {}) {
  const buffer = new Uint8Array(1024 * 1024);
  const writer = new GifWriter(buffer, width, height, { palette, background: 1, ...options });
  for (const f of frames) {
    writer.addFrame(f.x ?? 0, f.y ?? 0, f.w ?? width, f.h ?? height,
      f.pixels ?? new Uint8Array((f.w ?? width) * (f.h ?? height)).fill(1), f.options ?? {});
  }
  return buffer.slice(0, writer.end());
}
const parse = bytes => parseGIF(bytes.slice().buffer);
const images = gif => gif.frames.filter(f => f.image);
const loop = gif => gif.frames.find(f => f.application)?.application.blocks;

// Independent opaque-background compositor; transparency leaves the previous pixel intact.
function playback(gif) {
  const { width, height, backgroundColorIndex } = gif.lsd;
  const color = rgb => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
  const background = color(gif.gct[backgroundColorIndex]);
  let canvas = new Uint32Array(width * height).fill(background);
  return images(gif).map(frame => {
    const before = canvas.slice();
    const decoded = decompressFrame(frame, gif.gct);
    const { left, top, width: w, height: h } = decoded.dims;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const index = decoded.pixels[y * w + x];
      if (index !== decoded.transparentIndex)
        canvas[(top + y) * width + left + x] = color(decoded.colorTable[index]);
    }
    const shown = canvas.slice();
    if (frame.gce?.extras.disposal === 2) {
      for (let y = top; y < top + h; y++) canvas.fill(background, y * width + left, y * width + left + w);
    } else if (frame.gce?.extras.disposal === 3) canvas = before;
    return shown;
  });
}

test('noninteger scaling preserves patch boundaries, palettes, transparency and disposal playback', () => {
  const input = fixture(7, 9, [
    { pixels: Array.from({ length: 63 }, (_, i) => i % 4), options: { delay: 0 } },
    { x: 1, y: 2, w: 3, h: 4, pixels: [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3],
      options: { palette: [0xffffff, 0x112233, 0x445566, 0x778899], transparent: 0, disposal: 2, delay: 7 } },
    { x: 3, y: 1, w: 2, h: 3, pixels: [2, 0, 1, 0, 3, 2], options: { transparent: 0, disposal: 3, delay: 65535 } },
    { x: 2, y: 3, w: 2, h: 2, pixels: [0, 2, 3, 0], options: { transparent: 0, disposal: 1 } },
    { x: 6, y: 8, w: 1, h: 1, pixels: [3] },
  ], { loop: 4 });
  input[12] = 49;
  const original = input.slice();
  const source = parse(input);
  const output = resizeForTeams(input);
  assert.ok(output instanceof Uint8Array);
  assert.deepEqual(input, original, 'input must not be mutated');
  const target = parse(output);
  assert.equal(target.lsd.width, 180);
  assert.equal(target.lsd.height, 231);
  assert.deepEqual(target.gct, source.gct);
  assert.equal(target.lsd.backgroundColorIndex, 1);
  assert.equal(target.lsd.pixelAspectRatio, 49);
  assert.deepEqual(loop(target), loop(source));
  assert.equal(images(target).length, images(source).length);
  images(source).forEach((frame, i) => {
    const next = images(target)[i];
    const a = frame.image.descriptor, b = next.image.descriptor;
    for (const [position, size, scale] of [['left', 'width', 180 / 7], ['top', 'height', 231 / 9]]) {
      assert.equal(b[position], Math.ceil(a[position] * scale));
      assert.equal(b[size], Math.ceil((a[position] + a[size]) * scale) - b[position]);
    }
    assert.deepEqual(next.image.lct, frame.image.lct);
    assert.equal(next.gce?.delay ?? 0, frame.gce?.delay ?? 0);
    assert.equal(next.gce?.extras.disposal ?? 0, frame.gce?.extras.disposal ?? 0);
    assert.equal(next.gce?.extras.transparentColorGiven ?? false, frame.gce?.extras.transparentColorGiven ?? false);
    if (frame.gce?.extras.transparentColorGiven)
      assert.equal(next.gce.transparentColorIndex, frame.gce.transparentColorIndex);
  });
  const sourcePlayback = playback(source), targetPlayback = playback(target);
  sourcePlayback.forEach((frame, i) => {
    const expected = Uint32Array.from({ length: 180 * 231 }, (_, p) =>
      frame[Math.floor(Math.floor(p / 180) * 9 / 231) * 7 + Math.floor((p % 180) * 7 / 180)]);
    assert.deepEqual(targetPlayback[i], expected, `composited frame ${i}`);
  });
});

test('raw zero delay and a frame without GCE do not inherit prior metadata', () => {
  const source = fixture(2, 2, [
    { options: { delay: 17, transparent: 0, disposal: 3 } },
    {},
    { options: { delay: 0, disposal: 1 } },
  ]);
  assert.equal(images(parse(source))[1].gce, undefined);
  const frames = images(parse(resizeForTeams(source)));
  assert.deepEqual(frames.map(f => f.gce?.delay ?? 0), [17, 0, 0]);
  assert.deepEqual(frames.map(f => f.gce?.extras.disposal ?? 0), [3, 0, 1]);
  assert.deepEqual(frames.map(f => f.gce?.extras.transparentColorGiven ?? false), [true, false, false]);
});

test('loop absence, infinite looping and finite looping remain distinct', () => {
  for (const count of [undefined, 0, 3]) {
    const input = fixture(2, 3, [{}], count === undefined ? {} : { loop: count });
    assert.deepEqual(loop(parse(resizeForTeams(input))), loop(parse(input)));
  }
});

test('large-enough images return the original object; smaller images preserve aspect ratio', () => {
  for (const [w, h] of [[180, 180], [181, 200], [1024, 180]]) {
    const input = fixture(w, h, [{}]);
    assert.strictEqual(resizeForTeams(input), input);
  }
  for (const [w, h] of [[9, 7], [7, 9], [179, 180]]) {
    const result = parse(resizeForTeams(fixture(w, h, [{}])));
    assert.deepEqual([result.lsd.width, result.lsd.height],
      [Math.round(w * 180 / Math.min(w, h)), Math.round(h * 180 / Math.min(w, h))]);
  }
});

test('interlaced rows decode independently, including heights shorter than all four passes', () => {
  for (let height = 1; height <= 8; height++) {
    const width = 3;
    const expected = Array.from({ length: width * height }, (_, i) => (Math.floor(i / width) + i % width) % 4);
    const rows = [];
    for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]])
      for (let y = start; y < height; y += step) rows.push(...expected.slice(y * width, (y + 1) * width));
    // GIF89a header + LSD + four RGB entries = 25 bytes; no GCE or application block.
    const input = fixture(width, height, [{ pixels: rows }]);
    assert.equal(input[25], 0x2c);
    input[34] |= 0x40;
    const output = parse(resizeForTeams(input));
    const frame = decompressFrame(images(output)[0], output.gct);
    assert.deepEqual(Array.from(frame.pixels), Array.from({ length: frame.dims.width * frame.dims.height }, (_, p) =>
      expected[Math.floor(Math.floor(p / frame.dims.width) * height / frame.dims.height) * width
        + Math.floor((p % frame.dims.width) * width / frame.dims.width)]), `height ${height}`);
  }
});

test('rejects malformed, unsupported and out-of-bounds GIF metadata', () => {
  const valid = fixture(2, 2, [{}]);
  const cases = [new Uint8Array(), valid.slice(0, 12), valid.slice(0, -2)];
  const changed = (offset, value) => { const bytes = valid.slice(); bytes[offset] = value; return bytes; };
  cases.push(changed(0, 0), changed(6, 0), changed(7, 5), changed(26, 2), changed(28, 2));
  const gce = fixture(2, 2, [{ options: { delay: 1 } }]);
  assert.equal(gce[25], 0x21);
  for (const packed of [4 << 2, 7 << 2, 0x80, 0x02]) {
    const invalid = gce.slice(); invalid[28] = packed; cases.push(invalid);
  }
  for (const [i, bytes] of cases.entries()) assert.throws(() => resizeForTeams(bytes), `invalid fixture ${i}`);
});

test('enforces target size, input byte, frame count and total decoded-work limits', () => {
  assert.throws(() => resizeForTeams(fixture(1, 6, [{}])), 'target side exceeds 1024');
  assert.throws(() => resizeForTeams(new Uint8Array(8 * 1024 * 1024 + 1)), 'input exceeds 8 MiB');
  assert.throws(() => resizeForTeams(fixture(2, 2, Array.from({ length: 501 }, () => ({})))), '501 frames');
  const tinyPatch = { w: 1, h: 1, pixels: [1] };
  assert.throws(() => resizeForTeams(fixture(179, 179, Array(500).fill(tinyPatch))), 'combined canvas work exceeds 32 million');
  assert.throws(() => resizeForTeams(fixture(180, 180, Array(500).fill(tinyPatch))), 'limits apply even without resizing');
});

test('enforces the real encoded-output byte limit and accepts output just below it', () => {
  const maxBytes = 8 * 1024 * 1024;
  const side = 120, target = 180, frames = 280;
  assert.ok(Math.max(side, target) <= 1024);
  assert.ok(frames + 1 <= 500);
  assert.ok((side * side + target * target) * (frames + 1) <= 32000000);
  const colors = Array.from({ length: 256 }, (_, i) => i * 0x010101);
  const pixels = new Uint8Array(side * side);
  let seed = 1;
  for (let i = 0; i < pixels.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    pixels[i] = seed & 255;
  }
  const buffer = new Uint8Array(maxBytes);
  const writer = new GifWriter(buffer, side, side, { palette: colors });
  const headerLength = writer.getOutputBufferPosition();
  for (let i = 0; i < frames; i++) writer.addFrame(0, 0, side, side, pixels);
  let length = writer.end();
  assert.ok(length <= buffer.length, 'source encoding must fit before taking a subarray');
  const output = resizeForTeams(buffer.subarray(0, length));
  assert.ok(output.length < maxBytes);
  // Identical frames encode independently; one more must cross the actual byte cap.
  const frameBytes = (output.length - headerLength - 1) / frames;
  assert.ok(output.length + frameBytes > maxBytes);
  assert.equal(output.at(-1), 0x3b);
  const gif = parseGIF(output);
  assert.deepEqual([gif.lsd.width, gif.lsd.height], [target, target]);
  const decodedFrames = images(gif);
  assert.equal(decodedFrames.length, frames);
  const expected = Array.from({ length: target * target }, (_, p) =>
    pixels[Math.floor(Math.floor(p / target) * side / target) * side + Math.floor((p % target) * side / target)]);
  for (const frame of [decodedFrames[0], decodedFrames.at(-1)])
    assert.deepEqual(decompressFrame(frame, gif.gct).pixels, expected);

  writer.addFrame(0, 0, side, side, pixels);
  length = writer.end();
  assert.ok(length <= buffer.length, 'overflow fixture input must still fit in 8 MiB');
  const input = buffer.subarray(0, length);
  assert.equal(input.length, length);
  assert.throws(() => resizeForTeams(input), /^Error: GIF output exceeds 8 MiB$/);
});

test('GCE stays associated with its image across comments and loop application blocks', () => {
  const source = fixture(2, 2, [
    { pixels: [0, 1, 2, 3], options: { delay: 17, transparent: 0, disposal: 3 } },
    {},
  ]);
  assert.equal(source[33], 0x2c);
  const comment = [0x21, 0xfe, 2, 0x61, 0x62, 1, 0x63, 0];
  for (const identifier of ['NETSCAPE2.0', 'ANIMEXTS1.0']) {
    const application = fixture(2, 2, [{}], { loop: 4 }).slice(25, 44);
    application.set(Array.from(identifier, c => c.charCodeAt(0)), 3);
    const input = Uint8Array.of(...source.slice(0, 33), ...comment, ...application, ...comment, ...source.slice(33));
    const output = parse(resizeForTeams(input));
    const frames = images(output);
    assert.equal(frames.length, 2);
    assert.deepEqual(frames[0].gce, images(parse(source))[0].gce, identifier);
    assert.equal(frames[1].gce, undefined, 'GCE is consumed by only the next image');
    assert.deepEqual(Array.from(loop(output)), [1, 4, 0]);
    assert.deepEqual(playback(output), playback(parse(resizeForTeams(source))));
  }
});

test('local-only palettes preserve per-frame colors, transparency and pixel indexes', () => {
  const input = fixture(2, 2, [
    { pixels: [0, 1, 2, 3], options: { palette, delay: 3 } },
    { pixels: [1, 0, 0, 1], options: { palette: [0xffffff, 0x112233], transparent: 0, disposal: 2 } },
  ], { palette: null });
  const source = parse(input);
  const output = parse(resizeForTeams(input));
  assert.equal(source.gct, undefined);
  assert.equal(output.gct, undefined);
  assert.deepEqual([output.lsd.width, output.lsd.height], [180, 180]);
  assert.equal(images(output).length, 2);
  images(output).forEach((frame, i) => {
    const before = decompressFrame(images(source)[i], source.gct);
    const after = decompressFrame(frame, output.gct);
    assert.deepEqual(after.colorTable, before.colorTable);
    assert.deepEqual(frame.gce, images(source)[i].gce);
    assert.deepEqual(Array.from(after.pixels), Array.from({ length: 180 * 180 }, (_, p) =>
      before.pixels[Math.floor(Math.floor(p / 180) / 90) * 2 + Math.floor((p % 180) / 90)]));
  });
});

test('rejects missing palettes and invalid background, transparency and pixel indexes', () => {
  const valid = fixture(2, 2, [{}]);
  const missing = Uint8Array.of(...valid.slice(0, 13), ...valid.slice(25));
  missing[10] &= 0x7f;
  assert.throws(() => resizeForTeams(missing), /Invalid GIF palette index/);
  const background = valid.slice();
  background[11] = palette.length;
  assert.throws(() => resizeForTeams(background), /Invalid GIF background index/);
  for (const local of [undefined, [0xffffff, 0x112233]]) {
    const transparent = fixture(2, 2, [{ options: { palette: local, transparent: 0 } }]);
    transparent[31] = (local ?? palette).length;
    assert.throws(() => resizeForTeams(transparent), /Invalid GIF palette index/);
  }
  // Shrink each active table to two entries without changing the encoded index 3.
  for (const [local, packed, start, end] of [[undefined, 10, 19, 25], [palette, 34, 41, 47]]) {
    const input = fixture(2, 2, [{ pixels: [3, 3, 3, 3], options: { palette: local } }]);
    const invalid = Uint8Array.of(...input.slice(0, start), ...input.slice(end));
    invalid[packed] &= 0xf8;
    assert.throws(() => resizeForTeams(invalid), /Invalid GIF pixel index/);
  }
});

test('rejects plain text and unsupported, malformed or duplicate application metadata', () => {
  const valid = fixture(2, 2, [{}]);
  const application = fixture(2, 2, [{}], { loop: 4 }).slice(25, 44);
  const text = [0x21, 0x01, 12, 0, 0, 0, 0, 2, 0, 2, 0, 1, 1, 1, 0, 1, 0x41, 0];
  const insert = block => Uint8Array.of(...valid.slice(0, 25), ...block, ...valid.slice(25));
  assert.throws(() => resizeForTeams(insert(text)), /Unsupported GIF extension/);
  for (const [offset, value] of [[2, 10], [3, 0x58], [14, 2], [15, 2], [18, 1]]) {
    const invalid = application.slice();
    invalid[offset] = value;
    assert.throws(() => resizeForTeams(insert(invalid)), /Unsupported GIF application metadata/, `byte ${offset}`);
  }
  assert.throws(() => resizeForTeams(insert([...application, ...application])), /Unsupported GIF application metadata/);
});

function compressedFixture(data, minimum = 2) {
  const input = fixture(2, 2, [{}]);
  assert.equal(input[25], 0x2c);
  // Keep the descriptor, replace the LZW minimum and its subblocks, then terminate.
  return Uint8Array.of(...input.slice(0, 35), minimum, data.length, ...data, 0, 0x3b);
}

test('rejects malformed LZW streams and too few or excess decoded pixels', () => {
  for (const minimum of [1, 9])
    assert.throws(() => resizeForTeams(compressedFixture([0x0c], minimum)), /Invalid GIF image data/);
  const cases = [
    [[0x01], /must start with a clear code/], // First code is literal 1.
    [[0x3c], /Invalid GIF dictionary reference/], // 3-bit codes: clear, 7 (not yet defined).
    [[0x0c], /Truncated GIF pixel stream/], // clear, 1; not enough bits for another code.
    [[0x4c, 0x01], /Incomplete GIF pixels/], // clear, 1, end; only one of four pixels.
    [[0x8c, 0x0f], /Excess GIF pixels/], // clear, 1, 6, 7; expands to six pixels.
  ];
  for (const [data, error] of cases)
    assert.throws(() => resizeForTeams(compressedFixture(data)), error);
});

test('validates malformed compressed data even when no resizing is needed', () => {
  const input = fixture(180, 180, [{}]);
  assert.strictEqual(resizeForTeams(input), input);
  assert.equal(input[25], 0x2c);
  // Preserve the 180x180 descriptor but replace LZW data with clear, undefined code 7.
  const invalid = Uint8Array.of(...input.slice(0, 35), 2, 1, 0x3c, 0, 0x3b);
  assert.throws(() => resizeForTeams(invalid), /Invalid GIF dictionary reference/);
});

test('requires EOI after exactly the patch pixels, with only final-byte padding', () => {
  // clear, 0, 1, 2 (3 bits each), then 3 (4 bits): exactly four pixels in two bytes.
  const prefix = [0x44, 0x34];
  for (const side of [2, 180]) {
    const input = data => {
      const bytes = compressedFixture(data);
      bytes[6] = bytes[8] = side;
      return bytes;
    };
    // Padding bits are unspecified; clear may also occur between the pixels and EOI.
    for (const suffix of [[0x05], [0xf5], [0x54]]) {
      const bytes = input([...prefix, ...suffix]);
      const output = resizeForTeams(bytes);
      if (side === 180) assert.strictEqual(output, bytes);
      else assert.deepEqual(playback(parse(output)), playback(parse(resizeForTeams(input([...prefix, 0x05])))));
    }
    for (const [suffix, error] of [
      [[], /Truncated GIF pixel stream/],
      [[0x51], /Excess GIF pixels/], // Extra literal 1 before EOI.
      [[0x5f], /Invalid GIF dictionary reference/], // Undefined code 15 before EOI.
      [[0x04], /Excess GIF pixels/], // Clear and padding, but no EOI.
      [[0x05, 0x00], /Trailing GIF pixel data/],
      [[0x05, 0xff], /Trailing GIF pixel data/],
    ]) assert.throws(() => resizeForTeams(input([...prefix, ...suffix])), error, `${side}: ${suffix}`);
  }
});

test('accepts omggif terminal-width boundary and full-width EOI, but not a missing end code', () => {
  const pixels = [0, 1, 2, 0, 1, 2, 2, 3, 0, 1, 2, 3, 3, 0, 1];
  for (const side of [5, 180]) {
    const input = fixture(side, side, [{ w: 3, h: 5, pixels }]);
    const data = images(parse(input))[0].image.data.blocks;
    assert.equal(data.length, 6);
    assert.equal(data[5], 0x51); // Final literal 1, then four-bit EOI; decoder just grew to five bits.
    const replace = data => Uint8Array.of(...input.slice(0, 36), data.length, ...data, 0, 0x3b);
    const fullWidth = replace([...data, 0]); // Fifth EOI bit plus seven padding bits.
    const output = resizeForTeams(input), fullOutput = resizeForTeams(fullWidth);
    if (side === 180) {
      assert.strictEqual(output, input);
      assert.strictEqual(fullOutput, fullWidth);
    } else assert.deepEqual(output, fullOutput);
    for (const last of [0x11, 0x41, 0xf1]) {
      const invalid = data.slice();
      invalid[5] = last;
      assert.throws(() => resizeForTeams(replace(invalid)), /Truncated GIF pixel stream/);
    }
    assert.throws(() => resizeForTeams(replace([...data.slice(0, -1), 0x11, 0])), /Excess GIF pixels/);
    assert.throws(() => resizeForTeams(replace([...data.slice(0, -1), 0xf1, 1])), /Invalid GIF dictionary reference/);
    assert.throws(() => resizeForTeams(replace(data.slice(0, -1))), /Truncated GIF pixel stream/);
    assert.throws(() => resizeForTeams(replace([...data, 0, 0])), /Trailing GIF pixel data/);
  }
});

test('fragmented image data parses with bounded heap and preserves metadata and pixels', async () => {
  const source = fixture(2, 2, [{ pixels: [0, 1, 2, 3],
    options: { palette, delay: 17, transparent: 0, disposal: 3 } }], { loop: 4 });
  const data = images(parse(source))[0].image.data.blocks;
  assert.ok(data.length < 255);
  const worker = new Worker(`
    const assert = require('node:assert/strict');
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.url).then(({ resizeForTeams }) => {
      const { prefix, data, expected } = workerData;
      // Eight three-bit clear codes per three bytes; no dictionary or pixels accumulate.
      const clearBytes = 3_999_999, clears = [0x24, 0x49, 0x92];
      const bytes = new Uint8Array(prefix.length + 2 * (clearBytes + data.length) + 2);
      assert.ok(bytes.length < 8 * 1024 * 1024);
      bytes.set(prefix);
      let p = prefix.length;
      for (let i = 0; i < clearBytes + data.length; i++) {
        bytes[p++] = 1;
        bytes[p++] = i < clearBytes ? clears[i % 3] : data[i - clearBytes];
      }
      bytes[bytes.length - 1] = 0x3b;
      for (const side of [2, 180]) {
        bytes[6] = bytes[8] = side;
        const before = bytes.slice();
        const output = resizeForTeams(bytes);
        assert.deepEqual(bytes, before);
        if (side === 180) assert.strictEqual(output, bytes);
        else assert.deepEqual(output, expected);
      }
      parentPort.postMessage('parsed');
    });
  `, {
    eval: true,
    workerData: { prefix: source.slice(0, source.length - data.length - 3), data,
      expected: resizeForTeams(source), url: new URL('./gif-resize.js', import.meta.url).href },
    resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
  });
  let timeout;
  try {
    const result = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Fragmented GIF parsing timed out')), 10000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`GIF worker exited before reporting: ${code}`)));
    });
    assert.equal(result, 'parsed');
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
});

test('rejects cyclic LZW dictionary references without hanging the decoder', async () => {
  // clear, 6, 1, 6: a permissive decoder can give entry 6 a self-referencing prefix.
  const bytes = compressedFixture([0x74, 0x0c]);
  const worker = new Worker(`
    const assert = require('node:assert/strict');
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.url).then(({ resizeForTeams }) => {
      assert.throws(() => resizeForTeams(workerData.bytes), /Invalid GIF dictionary reference/);
      parentPort.postMessage('rejected');
    });
  `, {
    eval: true,
    workerData: { bytes, url: new URL('./gif-resize.js', import.meta.url).href },
    resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
  });
  let timeout;
  try {
    const result = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Cyclic GIF decoding timed out')), 5000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`GIF worker exited before reporting: ${code}`)));
    });
    assert.equal(result, 'rejected');
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
});
