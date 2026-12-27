/**
 * Animated GIF encoder.
 *
 * Each frame stores only the rectangle that changed since the previous frame,
 * with unchanged pixels inside it left transparent, and carries its own palette
 * of up to 256 colours chosen by median cut. A frame that changes nothing just
 * lengthens the previous frame's delay.
 *
 * No dependencies and nothing browser-specific: this module runs in the page
 * that composes the video and in Node for the tests.
 */
class ByteWriter {
    buffer = new Uint8Array(1 << 16);
    length = 0;
    ensure(extra) {
        if (this.length + extra <= this.buffer.length)
            return;
        const next = new Uint8Array(Math.max(this.buffer.length * 2, this.length + extra));
        next.set(this.buffer.subarray(0, this.length));
        this.buffer = next;
    }
    byte(value) {
        this.ensure(1);
        this.buffer[this.length++] = value;
    }
    u16(value) {
        this.ensure(2);
        this.buffer[this.length++] = value & 0xff;
        this.buffer[this.length++] = (value >> 8) & 0xff;
    }
    bytes(values) {
        this.ensure(values.length);
        this.buffer.set(values, this.length);
        this.length += values.length;
    }
    setU16(offset, value) {
        this.buffer[offset] = value & 0xff;
        this.buffer[offset + 1] = (value >> 8) & 0xff;
    }
    result() {
        return this.buffer.slice(0, this.length);
    }
}
/** Colours are grouped into 32 x 32 x 32 buckets before the palette is chosen. */
const BUCKETS = 1 << 15;
class Quantizer {
    counts = new Uint32Array(BUCKETS);
    sumR = new Uint32Array(BUCKETS);
    sumG = new Uint32Array(BUCKETS);
    sumB = new Uint32Array(BUCKETS);
    used = new Uint16Array(BUCKETS);
    usedCount = 0;
    /** After build(): bucket to palette index. */
    lookup = new Uint8Array(BUCKETS);
    reset() {
        for (let i = 0; i < this.usedCount; i++) {
            const key = this.used[i];
            this.counts[key] = 0;
            this.sumR[key] = 0;
            this.sumG[key] = 0;
            this.sumB[key] = 0;
        }
        this.usedCount = 0;
    }
    add(r, g, b) {
        const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        if (this.counts[key]++ === 0)
            this.used[this.usedCount++] = key;
        this.sumR[key] += r;
        this.sumG[key] += g;
        this.sumB[key] += b;
    }
    measure(keys, lo, hi) {
        let rMin = 31, rMax = 0, gMin = 31, gMax = 0, bMin = 31, bMax = 0, pixels = 0;
        for (let i = lo; i < hi; i++) {
            const key = keys[i];
            const r = key >> 10, g = (key >> 5) & 31, b = key & 31;
            if (r < rMin)
                rMin = r;
            if (r > rMax)
                rMax = r;
            if (g < gMin)
                gMin = g;
            if (g > gMax)
                gMax = g;
            if (b < bMin)
                bMin = b;
            if (b > bMax)
                bMax = b;
            pixels += this.counts[key];
        }
        const rSpread = rMax - rMin, gSpread = gMax - gMin, bSpread = bMax - bMin;
        if (gSpread >= rSpread && gSpread >= bSpread)
            return { lo, hi, pixels, shift: 5, spread: gSpread };
        if (rSpread >= bSpread)
            return { lo, hi, pixels, shift: 10, spread: rSpread };
        return { lo, hi, pixels, shift: 0, spread: bSpread };
    }
    /**
     * Chooses up to `maxColors` colours for the pixels added since reset() and
     * fills `lookup`. Palette indices start at `firstIndex`. Returns the colours
     * as RGB triples.
     */
    build(maxColors, firstIndex) {
        const keys = this.used.subarray(0, this.usedCount);
        const boxes = [this.measure(keys, 0, keys.length)];
        while (boxes.length < maxColors) {
            let best = -1;
            let bestScore = -1;
            for (let i = 0; i < boxes.length; i++) {
                const candidate = boxes[i];
                if (candidate.hi - candidate.lo < 2)
                    continue;
                const score = candidate.pixels * (candidate.spread + 1);
                if (score > bestScore) {
                    bestScore = score;
                    best = i;
                }
            }
            if (best < 0)
                break;
            const { lo, hi, pixels, shift } = boxes[best];
            keys.subarray(lo, hi).sort((a, b) => ((a >> shift) & 31) - ((b >> shift) & 31));
            // Cut where half of the pixels are on each side, leaving at least one colour on both.
            let cut = lo;
            let seen = 0;
            while (cut < hi - 1) {
                seen += this.counts[keys[cut]];
                cut++;
                if (seen >= pixels / 2)
                    break;
            }
            boxes[best] = this.measure(keys, lo, cut);
            boxes.push(this.measure(keys, cut, hi));
        }
        const colors = new Uint8Array(boxes.length * 3);
        boxes.forEach((colorBox, index) => {
            let r = 0, g = 0, b = 0, pixels = 0;
            for (let i = colorBox.lo; i < colorBox.hi; i++) {
                const key = keys[i];
                r += this.sumR[key];
                g += this.sumG[key];
                b += this.sumB[key];
                pixels += this.counts[key];
                this.lookup[key] = firstIndex + index;
            }
            if (pixels > 0) {
                colors[index * 3] = Math.round(r / pixels);
                colors[index * 3 + 1] = Math.round(g / pixels);
                colors[index * 3 + 2] = Math.round(b / pixels);
            }
        });
        return colors;
    }
}
const LZW_HASH_SIZE = 8191;
/** GIF's variant of LZW compression: variable-width codes, least significant bit first, in blocks of up to 255 bytes. */
function writeLzw(indices, minCodeSize, out) {
    out.byte(minCodeSize);
    const clearCode = 1 << minCodeSize;
    const endCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = endCode + 1;
    // Maps (code of the string so far, next pixel) to the code of the longer string.
    const hashKeys = new Int32Array(LZW_HASH_SIZE).fill(-1);
    const hashValues = new Uint16Array(LZW_HASH_SIZE);
    const block = new Uint8Array(255);
    let blockLength = 0;
    let bits = 0;
    let bitCount = 0;
    const emit = (code) => {
        bits |= code << bitCount;
        bitCount += codeSize;
        while (bitCount >= 8) {
            block[blockLength++] = bits & 0xff;
            bits >>>= 8;
            bitCount -= 8;
            if (blockLength === 255) {
                out.byte(255);
                out.bytes(block);
                blockLength = 0;
            }
        }
    };
    // The decoder learns one new string per code it reads, and widens its codes
    // when the next free code no longer fits. Mirror that after every code sent.
    const learned = () => {
        nextCode++;
        if (nextCode > 1 << codeSize && codeSize < 12)
            codeSize++;
    };
    emit(clearCode);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
        const pixel = indices[i];
        const key = (prefix << 8) | pixel;
        let slot = key % LZW_HASH_SIZE;
        let found = -1;
        while (hashKeys[slot] !== -1) {
            if (hashKeys[slot] === key) {
                found = hashValues[slot];
                break;
            }
            slot = slot + 1 === LZW_HASH_SIZE ? 0 : slot + 1;
        }
        if (found !== -1) {
            prefix = found;
            continue;
        }
        emit(prefix);
        if (nextCode < 4096) {
            hashKeys[slot] = key;
            hashValues[slot] = nextCode;
            learned();
        }
        else {
            // The table is full: start over.
            emit(clearCode);
            hashKeys.fill(-1);
            codeSize = minCodeSize + 1;
            nextCode = endCode + 1;
        }
        prefix = pixel;
    }
    emit(prefix);
    if (nextCode < 4096)
        learned();
    emit(endCode);
    if (bitCount > 0)
        block[blockLength++] = bits & 0xff;
    if (blockLength > 0) {
        out.byte(blockLength);
        out.bytes(block.subarray(0, blockLength));
    }
    out.byte(0);
}
export class GifEncoder {
    width;
    height;
    out = new ByteWriter();
    quantizer = new Quantizer();
    previous = null;
    delayOffset = -1;
    delay = 0;
    frameCount = 0;
    constructor(width, height) {
        if (!(width > 0 && width < 65536 && height > 0 && height < 65536))
            throw new Error('invalid GIF size');
        this.width = width;
        this.height = height;
        const out = this.out;
        out.bytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // "GIF89a"
        out.u16(width);
        out.u16(height);
        out.byte(0x70); // no shared palette; every frame brings its own
        out.byte(0); // background colour index
        out.byte(0); // pixel aspect ratio: square
        // Application extension that makes the animation loop for ever.
        out.bytes([0x21, 0xff, 0x0b]);
        out.bytes([0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30]); // "NETSCAPE2.0"
        out.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);
    }
    get frames() {
        return this.frameCount;
    }
    /**
     * Adds a frame. `rgba` holds width x height pixels, four bytes each; alpha is ignored.
     * `delayCs` is how long the frame stays up, in hundredths of a second.
     */
    addFrame(rgba, delayCs) {
        const { width, height, out, quantizer } = this;
        if (rgba.length !== width * height * 4)
            throw new Error('frame size does not match the GIF size');
        const delay = Math.max(1, Math.round(delayCs));
        const previous = this.previous;
        let x0 = 0, y0 = 0, x1 = width - 1, y1 = height - 1;
        if (previous) {
            x0 = width;
            y0 = height;
            x1 = -1;
            y1 = -1;
            for (let y = 0, p = 0; y < height; y++) {
                for (let x = 0; x < width; x++, p += 4) {
                    if (rgba[p] !== previous[p] || rgba[p + 1] !== previous[p + 1] || rgba[p + 2] !== previous[p + 2]) {
                        if (x < x0)
                            x0 = x;
                        if (x > x1)
                            x1 = x;
                        if (y < y0)
                            y0 = y;
                        y1 = y;
                    }
                }
            }
            if (x1 < 0) {
                // Nothing changed: keep the previous frame up for longer.
                this.delay = Math.min(0xffff, this.delay + delay);
                out.setU16(this.delayOffset, this.delay);
                return;
            }
        }
        const w = x1 - x0 + 1;
        const h = y1 - y0 + 1;
        const transparent = previous !== null;
        const firstColor = transparent ? 1 : 0;
        quantizer.reset();
        for (let y = y0; y <= y1; y++) {
            for (let x = x0, p = (y * width + x0) * 4; x <= x1; x++, p += 4) {
                const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
                if (!previous || r !== previous[p] || g !== previous[p + 1] || b !== previous[p + 2])
                    quantizer.add(r, g, b);
            }
        }
        const colors = quantizer.build(256 - firstColor, firstColor);
        const colorCount = firstColor + colors.length / 3;
        let paletteBits = 1;
        while (1 << paletteBits < colorCount)
            paletteBits++;
        const indices = new Uint8Array(w * h);
        const lookup = quantizer.lookup;
        for (let y = y0, i = 0; y <= y1; y++) {
            for (let x = x0, p = (y * width + x0) * 4; x <= x1; x++, p += 4, i++) {
                const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
                if (!previous || r !== previous[p] || g !== previous[p + 1] || b !== previous[p + 2]) {
                    indices[i] = lookup[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
                }
            }
        }
        // Graphic control extension: keep this frame in place, how long to show it, which index is transparent.
        out.bytes([0x21, 0xf9, 0x04, 0x04 | (transparent ? 1 : 0)]);
        this.delayOffset = out.length;
        this.delay = delay;
        out.u16(delay);
        out.byte(0);
        out.byte(0);
        // Image descriptor.
        out.byte(0x2c);
        out.u16(x0);
        out.u16(y0);
        out.u16(w);
        out.u16(h);
        out.byte(0x80 | (paletteBits - 1));
        const palette = new Uint8Array((1 << paletteBits) * 3);
        palette.set(colors, firstColor * 3);
        out.bytes(palette);
        writeLzw(indices, Math.max(2, paletteBits), out);
        if (previous)
            previous.set(rgba);
        else
            this.previous = Uint8Array.from(rgba);
        this.frameCount++;
    }
    finish() {
        if (this.frameCount === 0)
            throw new Error('a GIF needs at least one frame');
        this.out.byte(0x3b);
        return this.out.result();
    }
}
