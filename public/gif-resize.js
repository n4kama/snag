import { parseGIF, decompressFrame, GifWriter } from './vendor/gif-codec.js';

const MAX_BYTES = 8 * 1024 * 1024;

// gifuct-js tolerates truncated streams and cyclic dictionary references. Check
// code lengths, not pixels, before handing compressed data to its decoder.
function validateCodes(data, minimum, pixelCount) {
  const clear = 1 << minimum, end = clear + 1;
  const lengths = new Uint32Array(4096);
  let next = clear + 2, size = minimum + 1, previous = 0, bit = 0, pixels = 0;
  for (;;) {
    const offset = bit >> 3;
    const code = ((data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16)) >>> (bit & 7)) & ((1 << size) - 1);
    if (bit + size > data.length * 8) {
      // omggif 1.0.10 emits EOI at the old width when the final pixel grows it.
      if (pixels === pixelCount && size > minimum + 1 && next === (1 << (size - 1)) &&
          bit + size - 1 === data.length * 8 && code === end) return;
      throw new Error('Truncated GIF pixel stream');
    }
    if (bit === 0 && code !== clear) throw new Error('GIF pixel stream must start with a clear code');
    bit += size;
    if (code === clear) {
      next = clear + 2;
      size = minimum + 1;
      previous = 0;
      continue;
    }
    if (code === end) {
      if (pixels !== pixelCount) throw new Error('Incomplete GIF pixels');
      // Only unused bits in the final byte are padding; their values are unspecified.
      if (Math.ceil(bit / 8) !== data.length) throw new Error('Trailing GIF pixel data');
      return;
    }
    let length;
    if (code < clear) length = 1;
    else if (previous && code < next) length = lengths[code];
    else if (previous && code === next) length = previous + 1;
    else throw new Error('Invalid GIF dictionary reference');
    pixels += length;
    if (pixels > pixelCount) throw new Error('Excess GIF pixels');
    if (previous && next < 4096) {
      lengths[next++] = previous + 1;
      if (next === (1 << size) && size < 12) size++;
    }
    previous = length;
  }
}

/** Enlarge GIF patches without compositing or changing their palette indexes.
 * @param {Uint8Array} bytes @returns {Uint8Array}
 */
export function resizeForTeams(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_BYTES)
    throw new Error('GIF input must be at most 8 MiB');
  let pos = 0;
  const need = n => {
    if (pos + n > bytes.length) throw new Error('Truncated GIF');
  };
  const word = p => bytes[p] | (bytes[p + 1] << 8);
  const text = (p, n) => String.fromCharCode(...bytes.subarray(p, p + n));
  const subblocks = () => {
    let total = 0;
    for (;;) {
      need(1);
      const length = bytes[pos++];
      if (!length) return total;
      need(length);
      pos += length;
      total += length;
    }
  };
  need(13);
  if (!['GIF87a', 'GIF89a'].includes(text(0, 6))) throw new Error('Not a GIF');
  const width = word(6), height = word(8);
  const scale = Math.max(1, 180 / Math.min(width, height));
  const targetWidth = Math.round(width * scale), targetHeight = Math.round(height * scale);
  if (!width || !height || Math.max(width, height, targetWidth, targetHeight) > 1024)
    throw new Error('GIF source and target sides must be at most 1024 pixels');
  const colors = bytes[10] & 0x80 ? 2 ** ((bytes[10] & 7) + 1) : 0;
  pos = 13;
  need(colors * 3);
  pos += colors * 3;
  const headerEnd = pos;
  if (colors && bytes[11] >= colors) throw new Error('Invalid GIF background index');

  // Validate framing before the permissive decoder sees data or allocates pixels.
  // Keep only image ranges, so arbitrarily many comments cannot grow a parsed tree.
  const frames = [];
  let gce = null, loop;
  for (;;) {
    need(1);
    const start = pos, code = bytes[pos++];
    if (code === 0x3b) {
      if (pos !== bytes.length || gce !== null || !frames.length) throw new Error('Invalid GIF trailer');
      break;
    }
    if (code === 0x21) {
      need(1);
      const label = bytes[pos++];
      if (label === 0xf9) {
        need(6);
        const packed = bytes[pos + 1];
        if (gce !== null || bytes[pos] !== 4 || bytes[pos + 5] !== 0 ||
            (packed & 0xe2) || ((packed >> 2) & 7) > 3)
          throw new Error('Unsupported GIF graphic control');
        gce = start;
        pos += 6;
      } else if (label === 0xfe) {
        subblocks();
      } else if (label === 0xff) {
        need(17);
        if (loop !== undefined || bytes[pos] !== 11 ||
            !['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(text(pos + 1, 11)) ||
            bytes[pos + 12] !== 3 || bytes[pos + 13] !== 1 || bytes[pos + 16] !== 0)
          throw new Error('Unsupported GIF application metadata');
        loop = word(pos + 14);
        pos += 17;
      } else {
        throw new Error('Unsupported GIF extension');
      }
      continue;
    }
    if (code !== 0x2c) throw new Error('Invalid GIF block');
    need(9);
    const left = word(pos), top = word(pos + 2), w = word(pos + 4), h = word(pos + 6);
    const packed = bytes[pos + 8];
    if (!w || !h || left + w > width || top + h > height || (packed & 0x18))
      throw new Error('Invalid GIF patch bounds');
    pos += 9;
    const localColors = packed & 0x80 ? 2 ** ((packed & 7) + 1) : 0;
    need(localColors * 3 + 1);
    pos += localColors * 3;
    const paletteSize = localColors || colors;
    if (!paletteSize || (gce !== null && (bytes[gce + 3] & 1) && bytes[gce + 6] >= paletteSize))
      throw new Error('Invalid GIF palette index');
    const codeSize = bytes[pos++];
    const dataStart = pos, dataLength = subblocks();
    if (codeSize < 2 || codeSize > 8 || !dataLength) throw new Error('Invalid GIF image data');
    frames.push({ start, dataStart, dataLength, gce });
    gce = null;
    if (frames.length > 500 || (width * height + targetWidth * targetHeight) * frames.length > 32000000)
      throw new Error('GIF exceeds frame or decoded-work limit');
  }

  const enlarged = scale > 1;
  const output = enlarged ? new Uint8Array(MAX_BYTES) : null;
  const palette = table => table?.map(rgb => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]);
  const header = parseGIF(bytes.subarray(0, headerEnd));
  const writer = enlarged ? new GifWriter(output, targetWidth, targetHeight, {
    palette: palette(header.gct), loop,
  }) : null;
  if (output) {
    output[10] = bytes[10];
    output[11] = bytes[11];
    output[12] = bytes[12];
  }
  for (const range of frames) {
    const gceLength = range.gce === null ? 0 : 8;
    const prefixLength = headerEnd + gceLength + range.dataStart - range.start;
    const block = new Uint8Array(prefixLength + range.dataLength + Math.ceil(range.dataLength / 255) + 2);
    block.set(bytes.subarray(0, headerEnd));
    if (gceLength) block.set(bytes.subarray(range.gce, range.gce + 8), headerEnd);
    block.set(bytes.subarray(range.start, range.dataStart), headerEnd + gceLength);
    // The parser retains a view per subblock. Canonicalize without per-source-block allocations.
    let source = range.dataStart, dest = prefixLength, remaining = 0;
    for (let copied = 0; copied < range.dataLength; copied += 255) {
      const length = Math.min(255, range.dataLength - copied);
      block[dest++] = length;
      for (let i = 0; i < length; i++) {
        if (!remaining) remaining = bytes[source++];
        block[dest++] = bytes[source++];
        remaining--;
      }
    }
    block[block.length - 1] = 0x3b;
    const frame = parseGIF(block).frames[0];
    validateCodes(frame.image.data.blocks, frame.image.data.minCodeSize,
      frame.image.descriptor.width * frame.image.descriptor.height);
    const decoded = decompressFrame(frame, header.gct, false);
    for (const index of decoded.pixels) {
      if (!Number.isInteger(index) || index < 0 || index >= decoded.colorTable.length)
        throw new Error('Invalid GIF pixel index');
    }
    if (!writer) continue;
    const { left, top, width: w, height: h } = decoded.dims;
    const x = Math.ceil(left * targetWidth / width), y = Math.ceil(top * targetHeight / height);
    const tw = Math.ceil((left + w) * targetWidth / width) - x;
    const th = Math.ceil((top + h) * targetHeight / height) - y;
    const pixels = new Uint8Array(tw * th);
    for (let dy = 0; dy < th; dy++) {
      const sy = Math.floor((y + dy) * height / targetHeight) - top;
      for (let dx = 0; dx < tw; dx++) {
        const sx = Math.floor((x + dx) * width / targetWidth) - left;
        pixels[dy * tw + dx] = decoded.pixels[sy * w + sx];
      }
    }
    const position = writer.addFrame(x, y, tw, th, pixels, {
      palette: palette(frame.image.lct),
      delay: frame.gce?.delay ?? 0,
      disposal: frame.gce?.extras.disposal ?? 0,
      transparent: decoded.transparentIndex,
    });
    // Typed arrays silently ignore overflow writes; never return truncated output.
    if (position >= MAX_BYTES) throw new Error('GIF output exceeds 8 MiB');
  }
  if (!writer) return bytes;
  const length = writer.end();
  if (length > MAX_BYTES) throw new Error('GIF output exceeds 8 MiB');
  return output.slice(0, length);
}
