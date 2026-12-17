import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { Worker as NodeWorker } from 'node:worker_threads';
import { GifWriter, parseGIF, decompressFrame } from './vendor/gif-codec.js';

const page = new URL('./index.html', import.meta.url);
const html = readFileSync(page, 'utf8');
const MAX_BYTES = 8 * 1024 * 1024;
const url = 'https://example.test/emote.gif';
const signature = text => Uint8Array.from(text, c => c.charCodeAt(0));

// Execute the production declarations, not test copies of their implementation.
const source = [
  html.match(/^const MAX_GIF_BYTES = .+;$/m)?.[0],
  ...['grab', 'grabGif', 'resizeGif', 'shareGif'].map(name =>
    html.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, 'm'))?.[0]),
];
assert.ok(source.every(Boolean), 'all actual GIF helper declarations must be found');

function helpers(stubs) {
  return runInNewContext(`${source.join('\n')}\n({ grab, grabGif, resizeGif, shareGif })`, {
    Uint8Array, Error, AbortController, File,
    gifCache: new Map(), $busy: { hidden: true }, canShareFiles: true,
    navigator: { canShare: () => true, share: async () => {} },
    toast: () => {},
    fetch: () => assert.fail('unexpected fetch'),
    Worker: class { constructor() { assert.fail('unexpected worker'); } },
    ...stubs,
  }, { filename: 'index.html GIF helpers' });
}

function timers() {
  const scheduled = [], cleared = [], pending = new Set();
  return {
    scheduled,
    setTimeout(callback, delay) {
      assert.equal(delay, 10000, 'main-thread GIF deadlines must be 10 seconds');
      const timer = { callback, delay };
      scheduled.push(timer);
      pending.add(timer);
      return timer;
    },
    clearTimeout(timer) { cleared.push(timer); pending.delete(timer); },
    fire() {
      assert.equal(pending.size, 1);
      const [timer] = pending;
      pending.delete(timer);
      timer.callback();
    },
    assertCleared() {
      assert.equal(pending.size, 0, 'no timer may remain live');
      assert.deepEqual(cleared, scheduled, 'every scheduled timer must be cleared once');
    },
  };
}

function download(chunks = [signature('GIF89a')], contentLength = null) {
  const clock = timers();
  const state = { clock, reads: 0, cancels: 0, releases: 0, acquisitions: 0, aborts: [], fetches: [] };
  state.reader = {
    async read() {
      const value = chunks[state.reads++];
      if (value instanceof Error) throw value;
      return value === undefined ? { done: true } : { done: false, value };
    },
    async cancel() { state.cancels++; },
    releaseLock() { state.releases++; },
  };
  state.response = {
    ok: true, status: 200,
    headers: { get(name) { assert.equal(name.toLowerCase(), 'content-length'); return contentLength; } },
    body: { getReader() { state.acquisitions++; return state.reader; } },
  };
  state.fetch = async () => state.response;
  state.helpers = helpers({
    ...clock,
    fetch(request, { signal }) {
      state.fetches.push(request);
      state.signal = signal;
      signal.addEventListener('abort', () => state.aborts.push(signal.reason), { once: true });
      return state.fetch(signal);
    },
  });
  return state;
}

function assertDownloadCleanup(state, failed, acquired = true) {
  assert.deepEqual(state.fetches, [url]);
  assert.equal(state.clock.scheduled.length, 1);
  state.clock.assertCleared();
  assert.equal(state.signal.aborted, failed);
  assert.equal(state.aborts.length, Number(failed));
  assert.equal(state.acquisitions, Number(acquired));
  assert.equal(state.cancels, Number(failed && acquired));
  assert.equal(state.releases, Number(acquired));
}

for (const magic of ['GIF87a', 'GIF89a']) {
  test(`grabGif assembles bounded stream chunks with ${magic}`, { timeout: 1000 }, async () => {
    const bytes = Uint8Array.of(...signature(magic), 1, 2, 3);
    const state = download([bytes.subarray(0, 2), new Uint8Array(), bytes.subarray(2, 7), bytes.subarray(7)], '9');
    assert.deepEqual(await state.helpers.grabGif(url), bytes);
    assert.equal(state.reads, 5, 'read through EOF, including empty chunks');
    assertDownloadCleanup(state, false);
  });
}

test('grabGif copies one-byte fragments immediately and ignores empty chunks', { timeout: 1000 }, async () => {
  const bytes = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i % 256);
  bytes.set(signature('GIF89a'));
  const state = download();
  const fragment = new Uint8Array(1), empty = new Uint8Array();
  state.reader.read = async () => {
    const i = state.reads++;
    if (i === bytes.length * 2) return { done: true };
    // Reusing the fragment exposes deferred copying without a heap-size or GC assertion.
    fragment[0] = bytes[Math.floor(i / 2)];
    return { done: false, value: i % 2 ? empty : fragment };
  };
  assert.deepEqual(await state.helpers.grabGif(url), bytes);
  assert.equal(state.reads, bytes.length * 2 + 1);
  assertDownloadCleanup(state, false);
});

test('grabGif accepts exactly 8 MiB', { timeout: 1000 }, async () => {
  const bytes = new Uint8Array(MAX_BYTES);
  bytes.set(signature('GIF89a'));
  bytes[MAX_BYTES - 1] = 42;
  const state = download([bytes.subarray(0, 3), bytes.subarray(3)], String(MAX_BYTES));
  assert.deepEqual(await state.helpers.grabGif(url), bytes);
  assert.equal(state.reads, 3);
  assertDownloadCleanup(state, false);
});

for (const [name, configure, error] of [
  ['HTTP failure', state => { state.response.ok = false; state.response.status = 503; }, /HTTP 503/],
  ['missing body', state => { state.response.body = null; }, /GIF response has no readable body/],
  ['fetch failure', state => { state.fetch = async () => { throw new Error('network offline'); }; }, /network offline/],
]) {
  test(`grabGif rejects ${name} and aborts without acquiring a reader`, { timeout: 1000 }, async () => {
    const state = download();
    configure(state);
    await assert.rejects(state.helpers.grabGif(url), error);
    assert.equal(state.reads, 0);
    assertDownloadCleanup(state, true, false);
  });
}

for (const bytes of [new Uint8Array(), signature('GIF89'), signature('GIF90a'), signature('<html>')]) {
  test(`grabGif rejects invalid signature ${JSON.stringify(Array.from(bytes))}`, { timeout: 1000 }, async () => {
    const state = download([bytes]);
    await assert.rejects(state.helpers.grabGif(url), /Invalid GIF signature/);
    assert.equal(state.reads, 2);
    assertDownloadCleanup(state, true);
  });
}

test('grabGif rejects Content-Length above 8 MiB before reading', { timeout: 1000 }, async () => {
  const state = download(undefined, String(MAX_BYTES + 1));
  await assert.rejects(state.helpers.grabGif(url), /GIF exceeds 8 MiB/);
  assert.equal(state.reads, 0);
  assertDownloadCleanup(state, true);
});

for (const length of [null, '0', '6', 'not-a-number']) {
  test(`grabGif counts actual stream bytes with Content-Length ${JSON.stringify(length)}`, { timeout: 1000 }, async () => {
    const bytes = new Uint8Array(MAX_BYTES);
    bytes.set(signature('GIF89a'));
    const state = download([bytes, Uint8Array.of(1), Uint8Array.of(2)], length);
    await assert.rejects(state.helpers.grabGif(url), /GIF exceeds 8 MiB/);
    assert.equal(state.reads, 2, 'stop at the first overflowing chunk, not EOF');
    assertDownloadCleanup(state, true);
  });
}

test('grabGif preserves read errors even when reader cancellation rejects', { timeout: 1000 }, async () => {
  const error = new Error('stream disconnected');
  const state = download([signature('GIF89a'), error]);
  state.reader.cancel = async () => { state.cancels++; throw new Error('already closed'); };
  await assert.rejects(state.helpers.grabGif(url), actual => actual === error);
  assert.equal(state.reads, 2);
  assertDownloadCleanup(state, true);
});

test('grabGif normalizes non-Error rejections and cleans up the reader', { timeout: 1000 }, async () => {
  const state = download();
  state.reader.read = async () => { state.reads++; throw 'stream failed'; };
  await assert.rejects(state.helpers.grabGif(url), { name: 'Error', message: 'stream failed' });
  assertDownloadCleanup(state, true);
});

for (const phase of ['fetch', 'read']) {
  test(`grabGif timeout aborts a pending ${phase} and cleans up`, { timeout: 1000 }, async () => {
    const state = download();
    let started;
    const waiting = new Promise(resolve => { started = resolve; });
    const stall = signal => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    });
    if (phase === 'fetch') state.fetch = stall;
    else state.reader.read = () => { state.reads++; return stall(state.signal); };
    const rejection = assert.rejects(state.helpers.grabGif(url), /GIF download timed out/);
    await waiting;
    state.clock.fire();
    await rejection;
    assert.equal(state.signal.reason.message, 'GIF download timed out', 'cleanup must preserve the timeout reason');
    assertDownloadCleanup(state, true, phase === 'read');
  });
}

function workerHarness(stubs = {}) {
  const clock = timers();
  const state = { clock, workers: [], attempts: 0 };
  state.helpers = helpers({
    ...clock, ...stubs,
    Worker: class {
      constructor(path, options) {
        state.attempts++;
        assert.equal(path, './gif-worker.js');
        assert.equal(options.type, 'module');
        if (state.constructionError) throw state.constructionError;
        this.posts = [];
        this.terminations = 0;
        state.workers.push(this);
      }
      postMessage(data, transfer) {
        this.posts.push({ data, transfer });
        if (state.postError !== undefined) throw state.postError;
        state.onPost?.(this);
      }
      terminate() { this.terminations++; }
    },
  });
  return state;
}

function assertWorkerCleanup(state, input) {
  assert.equal(state.attempts, 1);
  assert.equal(state.workers.length, 1);
  const [worker] = state.workers;
  assert.equal(worker.terminations, 1);
  assert.equal(worker.posts.length, 1);
  assert.strictEqual(worker.posts[0].data, input, 'send raw bytes, not a { bytes } envelope');
  assert.equal(worker.posts[0].transfer.length, 1);
  assert.strictEqual(worker.posts[0].transfer[0], input.buffer, 'transfer the input buffer');
  assert.equal(state.clock.scheduled.length, 1);
  state.clock.assertCleared();
}

test('resizeGif resolves worker bytes and terminates the worker', { timeout: 1000 }, async () => {
  const state = workerHarness();
  const input = signature('GIF89a'), output = signature('GIF87a');
  const result = state.helpers.resizeGif(input);
  state.workers[0].onmessage({ data: { bytes: output } });
  assert.strictEqual(await result, output);
  assertWorkerCleanup(state, input);
});

for (const [name, trigger, error] of [
  ['reported error', worker => worker.onmessage({ data: { error: 'codec rejected GIF' } }), /codec rejected GIF/],
  ['falsy reported error', worker => worker.onmessage({ data: { error: 0 } }), { message: '0' }],
  ['error event', worker => worker.onerror({ message: 'module failed to load' }), /module failed to load/],
  ['error without message', worker => worker.onerror({}), /GIF worker failed/],
  ['messageerror event', worker => worker.onmessageerror({}), /Could not read GIF worker response/],
  ['timeout', (worker, clock) => clock.fire(), /GIF resize timed out/],
]) {
  test(`resizeGif cleans up after ${name}`, { timeout: 1000 }, async () => {
    const state = workerHarness(), input = signature('GIF89a');
    const rejection = assert.rejects(state.helpers.resizeGif(input), error);
    trigger(state.workers[0], state.clock);
    await rejection;
    assertWorkerCleanup(state, input);
  });
}

for (const [name, data] of [
  ['undefined', undefined], ['null', null], ['missing bytes', {}],
  ['raw bytes instead of envelope', signature('GIF89a')],
  ['ArrayBuffer', { bytes: new ArrayBuffer(6) }], ['array', { bytes: [1, 2, 3] }],
  ['empty bytes', { bytes: new Uint8Array() }], ['oversized bytes', { bytes: new Uint8Array(MAX_BYTES + 1) }],
]) {
  test(`resizeGif rejects ${name} and cleans up`, { timeout: 1000 }, async () => {
    const state = workerHarness(), input = signature('GIF89a');
    const rejection = assert.rejects(state.helpers.resizeGif(input), /Invalid GIF worker response/);
    state.workers[0].onmessage({ data });
    await rejection;
    assertWorkerCleanup(state, input);
  });
}

for (const error of [new Error('transfer failed'), 'transfer failed']) {
  test(`resizeGif cleans up after postMessage throws ${typeof error}`, { timeout: 1000 }, async () => {
    const state = workerHarness(), input = signature('GIF89a');
    state.postError = error;
    await assert.rejects(state.helpers.resizeGif(input), actual => {
      assert.ok(actual instanceof Error);
      assert.equal(actual.message, 'transfer failed');
      if (error instanceof Error) assert.strictEqual(actual, error);
      return true;
    });
    assertWorkerCleanup(state, input);
  });
}

test('resizeGif rejects worker construction failure without starting a timer', { timeout: 1000 }, async () => {
  const state = workerHarness();
  state.constructionError = new Error('Worker is blocked');
  await assert.rejects(state.helpers.resizeGif(signature('GIF89a')), error => error === state.constructionError);
  assert.equal(state.attempts, 1);
  assert.equal(state.workers.length, 0);
  assert.equal(state.clock.scheduled.length, 0);
  state.clock.assertCleared();
});

test('Original grab accepts bodies larger than the Teams limit and clears its deadline', { timeout: 1000 }, async () => {
  const bytes = new Uint8Array(MAX_BYTES + 1);
  bytes.set(signature('GIF89a'));
  bytes[MAX_BYTES] = 42;
  const clock = timers();
  let signal;
  const { grab } = helpers({ ...clock, fetch: async (request, init) => {
    assert.equal(request, url);
    signal = init.signal;
    return new Response(bytes);
  } });
  const blob = await grab(url);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
  assert.equal(signal.aborted, false);
  assert.equal(clock.scheduled.length, 1);
  clock.assertCleared();
});

test('Original HTTP failure aborts the fetch and cancels its unread body', { timeout: 1000 }, async () => {
  const clock = timers();
  let signal, cancels = 0;
  const body = new ReadableStream({
    pull: () => new Promise(() => {}),
    cancel() { cancels++; },
  });
  const { grab } = helpers({ ...clock, fetch: async (request, init) => {
    assert.equal(request, url);
    signal = init.signal;
    signal.addEventListener('abort', () => body.cancel(signal.reason), { once: true });
    return new Response(body, { status: 503 });
  } });
  await assert.rejects(grab(url), { message: 'HTTP 503' });
  assert.equal(signal.aborted, true);
  assert.equal(cancels, 1);
  assert.deepEqual(await body.getReader().read(), { done: true, value: undefined });
  assert.equal(clock.scheduled.length, 1);
  clock.assertCleared();
});

test('sharing creates a worker only for an uncached Teams request', { timeout: 1000 }, async () => {
  const bytes = signature('GIF89a'), shared = [], notices = [];
  let fetches = 0;
  const state = workerHarness({
    fetch: async () => { fetches++; return new Response(bytes); },
    navigator: { canShare: () => true, share: async ({ files }) => { shared.push(files[0]); } },
    toast: message => notices.push(message),
  });
  assert.equal(state.attempts, 0, 'loading helper declarations must not create a worker');
  assert.equal(state.clock.scheduled.length, 0);
  await state.helpers.shareGif('emote', url, 'original');
  assert.equal(state.attempts, 0, 'Original sharing must not resize');
  assert.equal(shared.length, 1);
  assert.equal(state.clock.scheduled.length, 1, 'Original download has a deadline');
  state.clock.assertCleared();
  let posted;
  const ready = new Promise(resolve => { posted = resolve; });
  state.onPost = posted;
  const sharing = state.helpers.shareGif('emote', url, 'teams');
  const worker = await ready;
  worker.onmessage({ data: { bytes } });
  await sharing;
  await state.helpers.shareGif('emote', url, 'teams');
  assert.equal(state.attempts, 1, 'cached Teams sharing must reuse its file');
  assert.equal(worker.terminations, 1);
  assert.equal(fetches, 2);
  assert.equal(shared.length, 3, notices.join('; '));
  assert.strictEqual(shared[1], shared[2]);
  assert.equal(shared[1].type, 'image/gif');
  assert.equal(shared[1].name, 'emote.gif');
  assert.deepEqual(new Uint8Array(await shared[1].arrayBuffer()), bytes);
  assert.equal(state.clock.scheduled.length, 3, 'Teams adds separate download and resize deadlines');
  state.clock.assertCleared();
});

test('actual resizeGif timeout terminates a non-yielding worker thread', { timeout: 7000 }, async t => {
  const clock = timers();
  let worker, watchdog;
  t.after(async () => {
    clearTimeout(watchdog);
    await worker?.thread.terminate();
  });
  class BrowserWorker {
    constructor(path, options) {
      assert.equal(path, './gif-worker.js');
      assert.equal(options.type, 'module');
      this.terminations = 0;
      this.thread = new NodeWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.once('message', () => {
          parentPort.postMessage('started');
          for (;;) {}
        });
      `, { eval: true });
      worker = this;
      this.started = new Promise(resolve => this.thread.once('message', resolve));
      this.exited = new Promise((resolve, reject) => {
        this.thread.once('exit', resolve);
        this.thread.once('error', reject);
      });
      this.thread.on('error', error => this.onerror?.({ message: error.message }));
    }
    postMessage(data, transfer) { this.thread.postMessage(data, transfer); }
    terminate() {
      this.terminations++;
      return this.thread.terminate();
    }
  }
  const { resizeGif } = helpers({ ...clock, Worker: BrowserWorker });
  const deadline = new Promise((resolve, reject) => {
    watchdog = setTimeout(() => reject(new Error('Busy worker did not exit in time')), 5000);
  });
  const rejection = assert.rejects(resizeGif(signature('GIF89a')), { message: 'GIF resize timed out' });
  const [, , exitCode] = await Promise.race([
    Promise.all([
      worker.started.then(message => {
        assert.equal(message, 'started');
        clock.fire();
      }),
      rejection,
      worker.exited,
    ]),
    deadline,
  ]);
  assert.equal(exitCode, 1, 'the busy thread must exit before fallback cleanup');
  assert.equal(worker.thread.threadId, -1, 'the thread must actually be stopped');
  assert.equal(worker.terminations, 1);
  assert.equal(clock.scheduled.length, 1);
  clock.assertCleared();
});

for (const valid of [true, false]) {
  test(`actual resizeGif and gif-worker.js ${valid ? 'resize a GifWriter fixture' : 'report an invalid GIF'}`,
    { timeout: 7000 }, async t => {
      const clock = timers(), workers = [];
      let watchdog;
      t.after(async () => {
        clearTimeout(watchdog);
        await Promise.all(workers.map(worker => worker.stopped ?? worker.thread.terminate()));
      });
      class BrowserWorker {
        constructor(path, options) {
          assert.equal(path, './gif-worker.js');
          assert.equal(options.type, 'module');
          this.messages = [];
          this.terminations = 0;
          // Adapt browser globals/events only; import the worker unchanged and preserve payloads.
          this.thread = new NodeWorker(`
            const { parentPort, workerData } = require('node:worker_threads');
            globalThis.self = globalThis;
            globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
            import(workerData).then(() => {
              parentPort.on('message', data => self.onmessage({ data }));
            });
          `, { eval: true, workerData: new URL(path, page).href });
          workers.push(this);
          this.thread.on('message', data => {
            this.messages.push(data);
            this.onmessage?.({ data });
          });
          this.thread.on('error', error => this.onerror?.({ message: error.message }));
          this.thread.on('messageerror', () => this.onmessageerror?.({}));
          this.thread.on('exit', code => {
            if (!this.terminations) this.onerror?.({ message: `Worker exited before replying: ${code}` });
          });
        }
        postMessage(data, transfer) {
          assert.strictEqual(data, input);
          assert.equal(transfer.length, 1);
          assert.strictEqual(transfer[0], input.buffer);
          this.thread.postMessage(data, transfer);
        }
        terminate() {
          this.terminations++;
          this.stopped = this.thread.terminate();
        }
      }
      const buffer = new Uint8Array(1024);
      const writer = new GifWriter(buffer, 2, 2, { palette: [0x000000, 0xff0000] });
      writer.addFrame(0, 0, 2, 2, Uint8Array.of(0, 1, 1, 0), { delay: 7 });
      const input = valid ? buffer.slice(0, writer.end()) : new Uint8Array(13);
      const { resizeGif } = helpers({ ...clock, Worker: BrowserWorker });
      const deadline = new Promise((resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error('Worker-thread integration timed out')), 5000);
      });
      const result = Promise.race([resizeGif(input), deadline]);
      if (valid) {
        const output = await result;
        assert.ok(output instanceof Uint8Array);
        assert.strictEqual(workers[0].messages[0].bytes, output, 'the real worker must return { bytes }');
        const gif = parseGIF(output);
        assert.deepEqual([gif.lsd.width, gif.lsd.height], [180, 180]);
        const frames = gif.frames.filter(frame => frame.image);
        assert.equal(frames.length, 1);
        assert.equal(frames[0].gce.delay, 7);
        const decoded = decompressFrame(frames[0], gif.gct);
        assert.deepEqual(Array.from(decoded.pixels), Array.from({ length: 180 * 180 }, (_, i) =>
          (Math.floor(i / 180 / 90) + Math.floor(i % 180 / 90)) % 2));
      } else {
        await assert.rejects(result, /Not a GIF/);
        assert.deepEqual(workers[0].messages, [{ error: 'Not a GIF' }]);
      }
      assert.equal(input.byteLength, 0, 'the real transfer must detach the input buffer');
      assert.equal(workers.length, 1);
      assert.equal(workers[0].terminations, 1);
      assert.equal(clock.scheduled.length, 1);
      clock.assertCleared();
    });
}
