/** The opening of the recorder's stream reaches the demuxer in one piece, and slips are retried. */

import assert from "node:assert/strict";

const FRONT = "../../custom_components/reolink_stamina/frontend";
const { describesAllTracks, flvLoader } = await import(`${FRONT}/playback/flv-loader.js`);

const HEADER = [0x46, 0x4c, 0x56, 1, 0, 0, 0, 0, 9, 0, 0, 0, 0];
const tag = (type, size) => [type, size >> 16, (size >> 8) & 255, size & 255, 0, 0, 0, 0, 0, 0, 0,
  ...new Array(size + 4).fill(7)];
const META = tag(18, 225);
const VIDEO = tag(9, 5000);
const AUDIO = tag(8, 4);
const bytes = (...parts) => Uint8Array.from(parts.flat());

// ------------------------------------------------------------------ when it is enough

assert.equal(describesAllTracks(bytes([0x46])), false);
assert.equal(describesAllTracks(bytes([1, 2, 3, 4])), true, "something else is not held");
assert.equal(describesAllTracks(bytes(HEADER, META, VIDEO)), false, "no sound yet");
assert.equal(describesAllTracks(bytes(HEADER, META, VIDEO, VIDEO, AUDIO)), true);
assert.equal(describesAllTracks(bytes(HEADER, META, VIDEO, AUDIO).slice(0, -1)), false);
assert.equal(describesAllTracks(bytes(HEADER, ...new Array(9).fill(VIDEO))), true, "silent recording");
assert.equal(describesAllTracks(bytes(HEADER, AUDIO)), false);
assert.equal(describesAllTracks(bytes(HEADER, AUDIO, VIDEO)), true, "sound first");

// ------------------------------------------------------------------ the loader

const LoaderStatus = { kIdle: 0, kConnecting: 1, kBuffering: 2, kError: 3, kComplete: 4 };
const LoaderErrors = { EXCEPTION: "Exception", HTTP_STATUS_CODE_INVALID: "HttpStatusCodeInvalid" };
class BaseLoader {
  destroy() { this._onDataArrival = null; }
}
const Loader = flvLoader({ BaseLoader, LoaderErrors, LoaderStatus });

async function load(chunks, { status = 200 } = {}) {
  const got = { data: [], errors: [], done: null };
  let signal;
  globalThis.fetch = async (_url, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({
      async start(control) {
        for (const chunk of chunks) {
          await new Promise((resolve) => setTimeout(resolve));
          control.enqueue(chunk);
        }
        control.close();
      },
    }), { status });
  };
  const loader = new Loader();
  loader._onDataArrival = (buffer, at, total) => got.data.push({ size: buffer.byteLength, at, total });
  loader._onError = (type, info) => got.errors.push({ type, ...info });
  loader._onComplete = (from, to) => (got.done = [from, to]);
  await loader.open({ url: "/clip" }, { from: 0, to: -1 });
  return { got, loader, aborted: () => signal.aborted };
}

{
  const whole = bytes(HEADER, META, VIDEO, AUDIO, VIDEO);
  const chunks = [];
  for (let at = 0; at < whole.length; at += 1000) chunks.push(whole.slice(at, at + 1000));
  const { got } = await load(chunks);
  assert.ok(got.data[0].size > HEADER.length + META.length + VIDEO.length + AUDIO.length - 1,
    "picture and sound are described in the first delivery");
  assert.equal(got.data.reduce((sum, part) => sum + part.size, 0), whole.length, "nothing is lost");
  let at = 0;
  for (const part of got.data) {
    assert.equal(part.at, at, "each part says where it belongs");
    at += part.size;
  }
  assert.deepEqual(got.done, [0, whole.length - 1]);
}
{
  const { got } = await load([bytes(HEADER, META, VIDEO)]);
  assert.equal(got.data.length, 1, "a stream that ends early is still handed over");
}
{
  const { got } = await load([], { status: 503 });
  assert.equal(got.errors[0].type, LoaderErrors.HTTP_STATUS_CODE_INVALID);
  assert.equal(got.errors[0].code, 503);
}
{
  const { loader, aborted } = await load([bytes(HEADER, META, VIDEO)]);
  loader.destroy();
  assert.ok(aborted(), "the recorder is let go of at once");
}

// ------------------------------------------------------------------ what a failure leads to

const saved = new Map();
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, value),
  removeItem: (key) => saved.delete(key),
};
globalThis.document = { hidden: false, createElement: () => ({ canPlayType: () => "" }) };
globalThis.window ??= globalThis;
globalThis.MediaSource = { isTypeSupported: () => true };
const { PlaybackSource } = await import(`${FRONT}/playback/source.js`);
const { ROUTE_REMUX, ROUTE_STREAM, readRouteMemory } = await import(`${FRONT}/playback/routes.js`);

const video = Object.assign(new EventTarget(), {
  currentTime: 0, paused: false, error: null, load() {}, removeAttribute() {},
});
const overlay = { show() {}, hide() {}, busy() {}, clearBusy() {} };
const source = new PlaybackSource({ video, overlay, onRouteChange() {}, onGiveUp() {} });
const opened = [];
source.open = (options) => opened.push({ route: source.route, ...options });
const event = { entry_id: "e", channel: 1, files: {} };
const begin = () => {
  opened.length = 0;
  source.reset({ event, stream: "sub" });
  source._begin(source.route, 30);
};

begin();
assert.equal(source.route, ROUTE_STREAM);
video.error = { code: 2 };
assert.equal(source.handleError().handled, true, "an element without a src attribute is heard");
assert.deepEqual(opened, [{ route: ROUTE_STREAM, seek: 30, quiet: true }], "same route, same place");
source._begin(source.route, 30);
source.handleError();
assert.equal(opened[1].route, ROUTE_REMUX, "a second slip moves on");
video.error = null;
source._begin(ROUTE_REMUX, 30);
video.currentTime = 1;
source._awaitMotion();
assert.deepEqual(readRouteMemory(), {}, "and is not held against the camera");

begin();
video.error = { code: 3 };
source.handleError();
assert.equal(opened[0].route === ROUTE_STREAM, false, "a codec that was refused is not retried");
video.error = null;
source._begin(source.route, 30);
video.currentTime = 0;
source._awaitMotion();
assert.deepEqual(readRouteMemory(), {}, "one frame is not a route that works");
video.currentTime = 1;
video.dispatchEvent(new Event("timeupdate"));
assert.equal(readRouteMemory()["e|1|sub"].route, source.route, "a picture that moves is");

// ------------------------------------------------------------------ running dry

{
  let end = 1.1;
  Object.assign(video, { buffered: { length: 1, start: () => 0, end: () => end }, playbackRate: 1 });
  source._player = {};
  source._decoding = true;
  source.ranDry();
  assert.deepEqual([video.playbackRate, source.filling], [0, true], "held still while it gets ahead");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(source.filling, true);
  end = 3;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual([video.playbackRate, source.filling], [1, false], "and goes on with a lead");
  source._complete = true;
  source.ranDry();
  assert.equal(source.filling, false, "the end of the recording is not a shortage");
  source._player = null;
}

// ------------------------------------------------------------------ a frame, then nothing

{
  // One frame in and standing still with footage in hand: set off once, and left alone after.
  source.reset({ event, stream: "sub" });
  source._player = { pause() {}, unload() {}, detachMediaElement() {}, destroy() {} };
  Object.assign(video, { currentTime: 0.07, paused: false, buffered: { length: 1, start: () => 0, end: () => 0.9 } });
  source._awaitMotion();
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(video.currentTime.toFixed(2), "0.09");
  video.currentTime = 0.4;
  video.dispatchEvent(new Event("timeupdate"));
  assert.equal(source._motion, null);
}

// ------------------------------------------------------------------ a stream that just stops

{
  const cut = { ...event, duration: 60 };
  opened.length = 0;
  source.reset({ event: cut, stream: "main" });
  source._begin(ROUTE_STREAM, 0);
  video.currentTime = 20;
  video.buffered = { length: 1, start: () => 0, end: () => 20.3 };
  source._checkCutShort();
  assert.deepEqual([opened.length, opened[0]?.seek], [1, 20], "carried on from where it was cut off");
  source._checkCutShort();
  assert.equal(opened.length, 1, "but not for ever");
  video.currentTime = 35;
  assert.equal(source._mayRetry, true, "until it has played on for a while");
  // Lost while paused: opened again once somebody presses play, not before.
  Object.assign(video, { paused: true });
  source._decoding = true;
  source._checkCutShort();
  assert.equal(opened.length, 1);
  video.paused = false;
  video.dispatchEvent(new Event("play"));
  assert.deepEqual([opened.length, opened[1].seek], [2, 35]);
  // Run dry at the cut, which the element calls paused as well, and a seek whose address failed.
  source._begin(ROUTE_STREAM, 0);
  Object.assign(video, { paused: true, ended: true, currentTime: 55 });
  source._passingFailure("it was cut off");
  assert.equal(opened.length, 3);
  video.ended = false;
  source._srcRoute = null;
  source._retriedAt = null;
  source._passingFailure("the stream could not be opened");
  assert.equal(opened.length, 4);
  video.paused = false;
  // A wait that already ran its course is not repeated on the same route.
  source._passingFailure("nothing arrived", { again: false });
  assert.equal(opened.at(-1).route === ROUTE_STREAM, false);
}
source.destroy();

console.log("FLV loader and failure tests passed");
