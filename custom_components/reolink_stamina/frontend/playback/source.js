/**
 * Getting a recording into the video element, whatever it takes.
 *
 * This owns the ladder described in `routes.js`: it opens the cheapest route, notices when
 * that route has failed, and works down to the next. Nothing above it needs to know which
 * rung is playing — only the chrome does, and that is told rather than asking.
 *
 * Everything it opens is addressed by an *absolute* offset into the recording, in seconds,
 * and every route seeks the same way: server-side, by reopening the recording somewhere
 * else. That is what makes footage nothing can seek by byte scrubbable at all. The element
 * therefore always plays from zero, and `timeOffset` is added back for display.
 *
 * When every route has failed there is nothing further to try. The recorder's own whole-file
 * download used to sit at the bottom of the ladder and was never worth having: unseekable,
 * minutes long, and carrying the very codec the browser had just refused. The player says so
 * and offers the download instead, which is a different thing entirely — assembled in the
 * browser, trimmed to the clip, and played locally by something that can.
 */

import { canDemux, decodedFrames, isHevcCodec, loadDemuxer } from "./demuxer.js";
import { flvLoader } from "./flv-loader.js";
import {
  CONVERTED_ROUTES,
  HEVC_SUPPORTED,
  ROUTE_LABELS,
  ROUTE_STREAM,
  ROUTE_TRANSCODE,
  convertedFormat,
  nextRoute,
  refuseHls,
  readRouteMemory,
  recalledRoute,
  rememberRoute,
  routeMemoryKeys,
  writeRouteMemory,
} from "./routes.js";

/** How often to ask whether anything is actually being decoded. */
const DECODE_POLL_MS = 250;
/**
 * How long a route may hold data it is not decoding before it counts as failed.
 *
 * Short, because by this point the bytes have arrived and a working decoder would already
 * have drawn something.
 */
const DECODE_STALL_MS = 4000;
/**
 * How long a route may produce nothing at all, data included.
 *
 * Generous: a recorder takes a second or two to answer, and an HLS session has to write two
 * segments before a playlist is worth handing to a player.
 */
const DECODE_CEILING_MS = 25000;
/**
 * The same, for a route Home Assistant is converting.
 *
 * Longer than the others on purpose, and longer than the server's own `FIRST_OUTPUT_TIMEOUT`
 * of thirty seconds. A converted route has a server-side startup cost the passthrough route
 * does not: the recorder is asked to seek, ffmpeg opens the input, and on a re-encode four
 * seconds of video have to be produced before there is a playlist worth handing over. Giving
 * up before the server has — which is what a twenty-five second ceiling did — abandons
 * conversions that were seconds from working, and on high resolution that is most of them.
 * The visible symptom was a player that dropped back to low resolution for no stated reason.
 */
const CONVERTED_CEILING_MS = 40000;

/**
 * How long a picture may stand still before the route counts as failed.
 *
 * An iPhone collects about three seconds of sound first, and a converted route sends what it
 * makes in pieces of four.
 */
const FROZEN_MS = 12000;
/**
 * A route that failed in passing is opened again, but not twice within this many seconds of
 * footage: one that plays on for longer than this is working.
 */
const RETRY_APART_S = 10;
/** What has arrived may still be on its way to the element for this long. */
const APPENDED_WITHIN_MS = 400;
/** A stream that stops this far short of the recording's end was cut off. */
const CUT_SHORT_S = 5;

/** A clock past this has moved. Safari nudges it a little on the first frame. */
const MOVED = 0.05;
/** And past this it is running, rather than having drawn a frame or two and stopped. */
const RUNNING = 0.3;
const MOTION_EVENTS = ["timeupdate", "pause"];
/**
 * How long Safari gets to start by itself, and how much footage makes it worth asking.
 *
 * About one clip in three it draws the first frame, says it is playing, and then stands still
 * until it has three seconds in hand. A seek of a fiftieth of a second sets it off at once.
 */
const NUDGE_AFTER_MS = 200;
const NUDGE_LEAD_S = 0.25;

/**
 * How far ahead of the picture a stream that ran dry once is let get before it goes on.
 *
 * The recorder sends a second of footage a second, so a clip that starts at once stays only a
 * third of a second ahead, and over a poor connection it would stop again at every hiccup. A
 * lead gathered once lasts, for the same reason, until the end of the clip.
 */
const LEAD_S = 1.5;
/** And how long that may take, on a connection that never gets ahead. */
const LEAD_WITHIN_MS = 6000;

/** What the element reports when it could not open the source at all. */
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;
const MEDIA_ERR_NETWORK = 2;
/** The code of the exception thrown for a codec that Media Source Extensions will not take. */
const NOT_SUPPORTED = 9;

export class PlaybackSource {
  /**
   * `onRouteChange` is how the chrome learns it has something new to say, and `onGiveUp` is
   * called when the ladder is exhausted — what to do about that is the player's business,
   * not this one's.
   */
  constructor({ video, overlay, onRouteChange, onGiveUp }) {
    this._video = video;
    this._overlay = overlay;
    this._onRouteChange = onRouteChange;
    this._onGiveUp = onGiveUp;

    this._api = null;
    this._event = null;
    this._stream = null;
    this._route = ROUTE_STREAM;
    /** The route that set the element's current src, so it can be torn down correctly. */
    this._srcRoute = null;
    /** The container the current src arrived in, where the server chose one. */
    this._srcFormat = null;
    /** Seconds into the recording that the current stream starts at. */
    this._timeOffset = 0;
    /** Set once this clip has proved the browser cannot decode its codec. */
    this._codecFailure = false;
    /**
     * Whether the recording is H.265, where the demuxer got far enough to say.
     *
     * Unknown on a route where nothing demuxes it here, which is either conversion,
     * and that matters: it is what tells a stalled decoder apart from a container this
     * browser could not read, which want opposite answers.
     */
    this._sourceIsHevc = false;
    /** Set once a frame has been decoded on the current route. */
    this._decoding = false;
    this._decodeProbe = null;
    this._player = null;
    /** Whether this clip got to its route by something other than what the browser can play. */
    this._byAccident = false;
    /** Where in the recording it was last opened again after failing. */
    this._retriedAt = null;
    /** Forgets to reopen a stream that failed while paused, where one is waiting for play. */
    this._later = null;
    /** Where the element's clock starts: at zero, except in a whole file opened part way in. */
    this._startsAt = 0;
    /** Stops gathering a lead, while one is being gathered. */
    this._fill = null;
    /** Whether everything the recorder had to send has arrived. */
    this._complete = false;
  }

  set api(api) {
    this._api = api;
  }

  get route() {
    return this._route;
  }

  get routeLabel() {
    return ROUTE_LABELS[this._route] || null;
  }

  /** Changes with every opening, so an answer that took a while can tell it is out of date. */
  get attempt() {
    return this._request;
  }

  /** Whether a frame has actually been decoded on the current route. */
  get confirmedDecoding() {
    return this._decoding;
  }

  /** Seconds into the recording that the current stream begins at. */
  get timeOffset() {
    return this._timeOffset;
  }

  /** Seconds into the recording currently shown, across a time-shifted stream. */
  get displayTime() {
    if (this._metadata) return this._metadata.seek;
    return this._timeOffset + (this._video.currentTime || 0);
  }

  /**
   * Point at a row and a resolution, and choose where to start from.
   *
   * The route is whatever worked for this camera, this resolution and this browser last
   * time, so the ladder is walked once and not on every clip; passthrough otherwise.
   * `keepRoute` is for a caller that wants the current route reloaded as it stands.
   */
  reset({ event, stream, keepRoute = false }) {
    // The next event can wait on detection history. Stop reporting the previous video's
    // time against it while that request is outstanding.
    this.destroy();
    this._event = event;
    this._stream = stream;
    this._codecFailure = false;
    this._sourceIsHevc = false;
    this._decoding = false;
    this._timeOffset = 0;
    this._byAccident = false;
    this._retriedAt = null;
    if (!keepRoute) this._route = this._recalledRoute(event, stream);
    return this._route;
  }

  _recalledRoute(event, stream) {
    const recalled = recalledRoute(readRouteMemory(), routeMemoryKeys(event, stream));
    // Only a conversion is worth recalling; anything else means "start from the top".
    return CONVERTED_ROUTES.has(recalled) ? recalled : ROUTE_STREAM;
  }

  /** Note that this route works here, so the next clip opens straight onto it. */
  _rememberWorkingRoute() {
    // A connection that dropped once says nothing about the next clip, and remembering what it
    // led to kept a camera on the slow route for months.
    if (!this._event || this._byAccident) return;
    const memory = readRouteMemory();
    const keys = routeMemoryKeys(this._event, this._stream);
    if (recalledRoute(memory, keys) === this._route) return;
    writeRouteMemory(rememberRoute(memory, keys, this._route));
  }

  // ------------------------------------------------------------------- opening

  /**
   * Open the recording at `seek` seconds in.
   *
   * `quiet` is for a caller that has already said what it is doing — changing route,
   * changing resolution, seeking — so its wording is not immediately overwritten.
   */
  async open({ seek = 0, quiet = false } = {}) {
    const event = this._event;
    if (!event) return;
    // Any previous demuxer or converted stream must go before another source is attached.
    this.destroy();
    // Two seeks into the same recording can finish out of order.
    this._request = Symbol();
    this._timeOffset = Math.max(0, Math.floor(seek));
    const file = this.fileFor(this._stream);

    if (!quiet) {
      this._overlay.show("mdi:progress-download", "Opening recording…", { spinner: true });
    }

    if (this._route === ROUTE_STREAM) await this._openPassthrough(file, seek);
    else await this._openConverted(file, seek);
  }

  /**
   * What identifies this row's recording in a given resolution.
   *
   * Empty for a resolution the panel never searched: the backend then resolves it from the
   * event's time window instead, which is why browsing does not pay for every resolution.
   */
  fileFor(stream) {
    return this._event?.files?.[stream] || { name: "", start_id: "", playback_id: "", offset: 0 };
  }

  /** The arguments every route shares: which recording, and where in it to begin. */
  _streamArgs(file, seek) {
    return {
      entryId: this._event.entry_id,
      channel: this._event.channel,
      stream: this._stream,
      allRecordings: this._event.all_recordings,
      filename: file.name,
      // The recording's start, not this row's: a long recording holds several rows.
      startId: file.file_start_id || file.start_id,
      playbackId: file.playback_id,
      // The camera stays the event's; only the device the bytes come from can differ.
      sourceEntryId: file.source_entry_id ?? null,
      sourceChannel: file.source_channel ?? null,
      offset: file.offset || 0,
      start: this._event.start,
      end: this._event.end,
      seek,
    };
  }

  /**
   * The recorder's own bytes: FLV where it streams them, or the recorded file itself where
   * it will not -- a Home Hub's event-sized MP4, or an RLN36's, which serves no other way.
   */
  async _openPassthrough(file, seek) {
    const request = this._request;
    // Fetched alongside the address rather than after it, for the first clip of a visit.
    const library = loadDemuxer().catch(() => null);
    let source;
    try {
      source = await this._api.streamUrl(this._streamArgs(file, seek));
    } catch (err) {
      if (this._request !== request) return;
      // eslint-disable-next-line no-console
      console.warn("Reolink Stamina: stream unavailable", err);
      this._giveUpUnless(this._passingFailure("the stream could not be opened"));
      return;
    }
    if (this._request !== request) return; // switched away while opening

    if (source.mime === "video/mp4") {
      this._begin(ROUTE_STREAM, 0);
      // Native MP4 time starts at the file, which can span several timeline rows.
      this._timeOffset = Math.min(0, Math.floor(seek) - (Number(source.file_seek) || 0));
      this._video.src = source.url;
      const startAt = Math.max(0, Number(source.file_seek) || 0);
      this._startsAt = startAt;
      if (startAt) {
        // Until metadata arrives, the element reports file time zero, possibly hours
        // before this row. Keep the requested position through that first timeupdate.
        const ready = () => {
          this._video.currentTime = startAt;
          this._metadata = null;
        };
        this._metadata = { ready, seek: Math.floor(seek) };
        this._video.addEventListener("loadedmetadata", ready, { once: true });
      }
      this._video.load();
      this._armDecodeProbe();
      this._attemptPlay(this._video.play());
      return;
    }

    const demuxer = await library;
    if (this._request !== request) return;
    if (!canDemux(demuxer)) {
      // No Media Source Extensions, which is an iPhone before iOS 17.1: nothing here can demux FLV.
      this._giveUpUnless(this.failover("this browser has no Media Source Extensions", false));
      return;
    }

    try {
      this._begin(ROUTE_STREAM, seek);
      const player = demuxer.createPlayer(
        { type: "flv", isLive: true, url: source.url },
        {
          enableStashBuffer: false,
          stashInitialSize: 128,
          lazyLoad: false,
          customLoader: flvLoader(demuxer),
        }
      );
      this._player = player;
      player.attachMediaElement(this._video);
      // Answered a moment later: either may destroy the player, which it does not survive while
      // it is still telling its listeners.
      const heard = (answer) => (...args) => setTimeout(() => this._player === player && answer(...args));
      player.on(demuxer.Events.ERROR, heard((type, detail, info) => {
        // Anything but a format this browser has no use for is a matter of this moment.
        const passing =
          type === demuxer.ErrorTypes.NETWORK_ERROR ||
          (detail === demuxer.ErrorDetails.MEDIA_MSE_ERROR && info?.code !== NOT_SUPPORTED);
        if (passing && !this._video.error) this._giveUpUnless(this._passingFailure(detail));
        else this.handleError();
      }));
      player.on(demuxer.Events.MEDIA_INFO, heard((info) => this.handleMediaInfo(info)));
      player.on(demuxer.Events.LOADING_COMPLETE, heard(() => this._onAllArrived()));
      player.load();
      this._armDecodeProbe();
      this._attemptPlay(player.play());
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("Reolink Stamina: stream unavailable", err);
      this._giveUpUnless(this.failover("the stream could not be opened"));
    }
  }

  /**
   * A recording Home Assistant is converting for us — repackaged, or re-encoded.
   *
   * Seeks the same way as the passthrough route, so everything the scrub bar does still
   * applies; only the bytes take a different path to get here.
   */
  async _openConverted(file, seek) {
    const request = this._request;
    const format = convertedFormat();
    try {
      const { url } = await this._api.streamUrl({
        ...this._streamArgs(file, seek),
        route: this._route,
        format,
      });
      if (this._request !== request) return; // switched away while opening

      this._begin(this._route, seek, format);
      // An iPhone only feeds the demuxer with AirPlay off. A stream it plays itself can have it.
      this._video.disableRemotePlayback = false;
      this._video.src = url;
      this._video.load();
      this._armDecodeProbe();
      this._attemptPlay(this._video.play());
    } catch (err) {
      if (this._request !== request) return;
      // eslint-disable-next-line no-console
      console.warn("Reolink Stamina: conversion unavailable", err);
      this._giveUpUnless(
        this.failover(err?.message || "the conversion could not be started"),
        err?.message
      );
    }
  }

  /** Common bookkeeping for a route that has just been handed a URL. */
  _begin(route, seek, format = null) {
    this._timeOffset = Math.max(0, Math.floor(seek));
    this._srcRoute = route;
    this._srcFormat = format;
  }

  _attemptPlay(attempt) {
    if (attempt?.catch) {
      // Autoplay blocked: offer an explicit play button instead of failing.
      const request = this._request;
      attempt.catch(() => {
        if (request === this._request) this._overlay.show(null, "", { play: true });
      });
    }
  }

  // ------------------------------------------------------------------ failures

  /**
   * Move to another route, keeping the place in the recording.
   *
   * Every route reopens the recording server-side, so a route change is simply the same
   * offset asked for a different way.
   */
  enterRoute(route) {
    const resumeAt = this.displayTime;
    this._route = route;
    this._retriedAt = null; // what the last route did is not held against this one
    this._onRouteChange();
    this._overlay.show(
      ROUTE_LABELS[route]?.icon || "mdi:progress-clock",
      route === ROUTE_TRANSCODE
        ? "This browser cannot play this recording, so Home Assistant is converting it…"
        : "This browser cannot play the recorder's own stream, so Home Assistant is repackaging it…",
      { spinner: true }
    );
    this.open({ seek: resumeAt, quiet: true });
  }

  /**
   * Give up on the current route and try the next one down the ladder.
   *
   * Returns false when there was nothing left to try, which is the caller's cue to explain
   * the failure rather than keep spinning.
   */
  failover(reason, decodeFailure = false) {
    const next = nextRoute(this._route, { decodeFailure });
    if (!next) return false;
    // eslint-disable-next-line no-console
    console.debug(`Reolink Stamina: ${this._route} route failed (${reason}); trying ${next}`);
    this.enterRoute(next);
    return true;
  }

  get _mayRetry() {
    return this._retriedAt === null || Math.abs(this.displayTime - this._retriedAt) > RETRY_APART_S;
  }

  /**
   * The stream closed without an error, which a recorder that went away does as well as one
   * that is finished. Only once: a recording can hold less than the search said it would.
   */
  _onAllArrived() {
    this._complete = true;
    const player = this._player;
    setTimeout(() => this._player === player && this._checkCutShort(), APPENDED_WITHIN_MS);
  }

  _checkCutShort() {
    const { buffered } = this._video;
    const arrived = this._timeOffset + (buffered.length ? buffered.end(buffered.length - 1) : 0);
    if (arrived < (this._event?.duration || 0) - CUT_SHORT_S && this._mayRetry) {
      this._passingFailure("it was cut off");
    }
  }

  /**
   * Answer a failure that says nothing about what this browser can play: a connection that
   * dropped, a recorder that was busy, a picture that stopped arriving.
   *
   * The same route is opened again from the same place, since it starts in a fraction of the
   * time any conversion takes. Only when that fails too is the next one tried, and what then
   * plays is not remembered.
   */
  _passingFailure(reason, { again = true } = {}) {
    if (this._srcRoute !== null && this._decoding && this._video.paused && !this._video.ended) {
      // Opening it plays it, and somebody paused this. It can wait until they are back.
      const resume = () => {
        this._later = null;
        this._giveUpUnless(this._passingFailure(reason, { again }));
      };
      this._later?.();
      this._later = () => this._video.removeEventListener("play", resume);
      this._video.addEventListener("play", resume, { once: true });
      return true;
    }
    if (again && this._mayRetry) {
      this._retriedAt = this.displayTime;
      // eslint-disable-next-line no-console
      console.debug(`Reolink Stamina: ${this._route} route failed (${reason}); opening it again`);
      this._overlay.busy();
      this.open({ seek: this.displayTime, quiet: true });
      return true;
    }
    this._byAccident = true;
    return this.failover(reason);
  }

  /**
   * Say that this clip cannot be played here, and offer the thing that does work.
   *
   * The end of the ladder, and deliberately not another attempt: a download is assembled in
   * the browser from the recorder's own bytes and played by something that can decode them,
   * which is a better answer than a minutes-long file in the codec that just failed.
   */
  _giveUpUnless(handled, detail = null) {
    if (!handled) this._onGiveUp(detail);
  }

  /**
   * Handle an error from the element or the demuxer.
   *
   * Returns whether it was dealt with here. When it was not, the ladder is exhausted and
   * only the player can decide what to say — or whether the other resolution is worth a try.
   */
  handleError() {
    // Not by the `src` attribute: an iPhone's demuxer hands the element an object instead.
    if (this._srcRoute === null) return { handled: true, decodeFailure: false };

    // Before anything is read into the failure: a browser that asked for a playlist and then
    // would not open one has said nothing about the recording at all.
    if (this._retryWithoutHls()) return { handled: true, decodeFailure: false };

    // A decode failure means the bytes arrived fine and the codec is the problem, so
    // repackaging would change nothing: what has to change is the codec.
    const mediaError = this._video.error;
    if (mediaError?.code === MEDIA_ERR_NETWORK) {
      return { handled: this._passingFailure("the connection dropped"), decodeFailure: false };
    }
    const decodeFailure = Boolean(mediaError && (mediaError.code === 3 || mediaError.code === 4));
    if (decodeFailure) this._codecFailure = true;

    // The stream may fail well after the URL was handed over, since the recorder only
    // answers once something reads it.
    const moved = this.failover(
      decodeFailure ? "the codec was refused" : "the route failed",
      decodeFailure
    );
    return { handled: moved, decodeFailure };
  }

  /**
   * Reopen the current route as MP4, where the browser refused the playlist itself.
   *
   * The container a conversion arrives in is chosen from what the browser says it can play,
   * and `canPlayType` answers "maybe" — a promise, not a guarantee. When it turns out to be
   * wrong the element reports that it could not open the source *at all*, which is a
   * different thing from every other failure here: nothing was demuxed, no decoder was asked,
   * and the recording has not been read. Falling over to the next rung would only carry the
   * same unopenable playlist down with it, so the same rung is retried in the other container
   * instead, and the ladder proper starts again from what that says.
   *
   * Only where Media Source Extensions exist, because that is what makes MP4 an alternative.
   * A browser with native HLS and no MSE is an iPhone, where the playlist is the only thing
   * that ever works and retrying would take away the one route it has.
   */
  _retryWithoutHls() {
    if (this._srcFormat !== "hls") return false;
    if (this._video.error?.code !== MEDIA_ERR_SRC_NOT_SUPPORTED) return false;
    if (!globalThis.MediaSource) return false;

    refuseHls();
    // eslint-disable-next-line no-console
    console.debug("Reolink Stamina: this browser claimed HLS and would not open one; using MP4");
    this.open({ seek: this.displayTime, quiet: true });
    return true;
  }

  /**
   * Act on what the demuxer says the stream contains.
   *
   * Only one thing here is decided in advance rather than on failure, and only because the
   * browser itself answers it: whether it can decode HEVC at all. Chrome and Firefox
   * cannot, and their Media Source Extensions accept the stream anyway and then draw
   * nothing — the black window the conversions exist for.
   */
  handleMediaInfo(info) {
    this._sourceIsHevc = isHevcCodec(info?.videoCodec);
    if (!this._sourceIsHevc || HEVC_SUPPORTED) return;
    this._codecFailure = true;
    this.failover("this browser cannot decode H.265", true);
  }

  /**
   * Watch for a route that loads, reports no error, and never draws anything.
   *
   * This is the black window users report, and it has two shapes. Chrome and Firefox accept
   * an H.265 stream into Media Source Extensions and quietly decline to decode it; Safari
   * goes further and reports a size, a duration and `readyState` for a stream its decoder
   * then stalls on. Neither fires an error, and both look healthy from every angle except
   * one — no frame ever arrives.
   *
   * So this polls the frame counter rather than trusting a single deadline, and separates
   * "still loading" from "loaded and not decoding": an HLS session legitimately takes
   * several seconds to produce its first segments, while a stalled decoder sits on data it
   * is doing nothing with.
   */
  _armDecodeProbe() {
    this._clearDecodeProbe();
    // Also what tells the loading spinner that a picture has arrived, not only what starts
    // a failover.
    this._decoding = false;
    this._probeStartedAt = Date.now();
    this._dataSince = null;
    this._decodeProbe = setInterval(() => this._checkDecoding(), DECODE_POLL_MS);
  }

  _clearDecodeProbe() {
    if (this._decodeProbe !== null) clearInterval(this._decodeProbe);
    this._decodeProbe = null;
  }

  /**
   * Decide whether this route is drawing, still trying, or done for.
   *
   * `decodedFrames` returns null on a browser that will not say, and there the old signals
   * are all there is: a size, some data, and a clock that has moved.
   */
  _checkDecoding() {
    const video = this._video;
    if (!this._event) {
      this._clearDecodeProbe();
      return;
    }

    const frames = decodedFrames(video);
    const hasData = video.readyState >= 2;
    const decoding =
      frames === null ? hasData && video.videoWidth > 0 && video.currentTime > 0 : frames > 0;
    if (decoding) {
      this._clearDecodeProbe();
      this._decoding = true;
      // Only now is there something to look at, so only now does the spinner come down.
      this._overlay.hide();
      this._awaitMotion();
      // And only now is the route worth claiming: "playing straight from the recorder" is a
      // different statement from "opened and waiting to see", and the badge makes it.
      this._onRouteChange();
      return;
    }

    // Nothing is expected of a video nobody has pressed play on: autoplay was blocked and
    // the overlay is asking. Time spent paused is not time spent failing, so both clocks
    // are pushed along with it.
    if (video.paused) {
      this._probeStartedAt = Date.now();
      this._dataSince = null;
      return;
    }

    if (hasData && this._dataSince === null) this._dataSince = Date.now();
    const stalled = this._dataSince !== null && Date.now() - this._dataSince > DECODE_STALL_MS;
    const ceiling = CONVERTED_ROUTES.has(this._srcRoute) ? CONVERTED_CEILING_MS : DECODE_CEILING_MS;
    const silent = Date.now() - this._probeStartedAt > ceiling;
    if (!stalled && !silent) return;

    this._clearDecodeProbe();

    // A stream that arrived and would not decode is the decoder's failure, not the
    // container's — but only where we know the codec, since repackaging is the right answer
    // to an H.264 stream this browser could not read.
    const blame = stalled && this._sourceIsHevc;
    this._giveUpUnless(
      stalled
        ? this.failover("nothing was decoded", blame)
        : this._passingFailure("nothing arrived", { again: false }) // a long wait already
    );
  }

  /**
   * Between the first frame and the picture moving. Keep the spinner over that frame, or it
   * looks like a clip that froze.
   *
   * One that never moves did freeze. The route is only worth remembering, or keeping, once
   * the picture has moved.
   */
  _awaitMotion() {
    const video = this._video;
    this._clearMotion();
    let nudged = 0;
    const played = () => video.currentTime - this._startsAt - nudged;
    if (played() > RUNNING) {
      this._rememberWorkingRoute();
      return;
    }
    if (!video.paused && played() <= MOVED) this._overlay.busy();
    let at = video.currentTime;
    let since = Date.now();
    const look = () => {
      if (played() > MOVED) this._overlay.clearBusy();
      if (played() > RUNNING) {
        this._clearMotion();
        this._rememberWorkingRoute();
        return;
      }
      if (video.currentTime !== at || video.paused || document.hidden) {
        // Standing still is what was asked for, or what a tab in the background does.
        at = video.currentTime;
        since = Date.now();
        if (video.paused) this._overlay.clearBusy();
        return;
      }
      const still = Date.now() - since;
      if (!nudged && this._player && still > NUDGE_AFTER_MS && this._lead() > NUDGE_LEAD_S) {
        nudged = 0.02;
        video.currentTime += nudged;
      } else if (still > FROZEN_MS) {
        this._clearMotion();
        this._giveUpUnless(this._passingFailure("the picture froze"));
      }
    };
    const timer = setInterval(look, 100);
    for (const type of MOTION_EVENTS) video.addEventListener(type, look);
    this._motion = () => {
      clearInterval(timer);
      for (const type of MOTION_EVENTS) video.removeEventListener(type, look);
    };
  }

  _clearMotion() {
    this._motion?.();
    this._motion = null;
  }

  /** Whether the picture is held still on purpose, to get some way ahead of it. */
  get filling() {
    return this._fill !== null;
  }

  /** Seconds of footage in hand that follow on from the picture, a hairline of a gap aside. */
  _lead() {
    const { buffered, currentTime } = this._video;
    for (let i = 0; i < buffered.length; i += 1) {
      if (buffered.start(i) <= currentTime + 0.1 && buffered.end(i) > currentTime) return buffered.end(i) - currentTime;
    }
    return 0;
  }

  /** The element ran out of footage mid-clip: hold it until there is enough to go on with. */
  ranDry() {
    const video = this._video;
    const moving = this._player && this._decoding && !this._motion;
    if (!moving || this.filling || this._complete || video.paused) return;
    const since = Date.now();
    let most = this._lead();
    let grew = since;
    // Stopped by its speed: a pause would be taken for somebody pressing the button.
    video.playbackRate = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const ahead = this._lead();
      if (ahead > most) [most, grew] = [ahead, now];
      if (now - grew > FROZEN_MS && !this._complete && !video.paused) {
        this._stopFilling();
        this._giveUpUnless(this._passingFailure("the recording stopped arriving"));
        return;
      }
      const enough = ahead >= LEAD_S || (ahead > 0.3 && now - since > LEAD_WITHIN_MS);
      if (!enough && !this._complete && !video.paused) return;
      this._stopFilling();
      this._overlay.clearBusy();
    }, 100);
    this._fill = () => clearInterval(timer);
  }

  _stopFilling() {
    if (!this._fill) return;
    this._fill();
    this._fill = null;
    this._video.playbackRate = 1;
  }

  /** The element says it has data; check straight away rather than waiting for the poll. */
  noteDecoded() {
    if (this._decodeProbe !== null) this._checkDecoding();
  }

  /**
   * Tear down whatever is playing, so an abandoned stream stops being pulled.
   *
   * The converted routes matter most here: each is a live HTTP response with ffmpeg on the
   * other end, and the server only stops converting when the element lets go of the URL.
   * Pausing does not do it.
   */
  destroy() {
    this._request = null;
    if (this._metadata) {
      this._video.removeEventListener("loadedmetadata", this._metadata.ready);
      this._metadata = null;
    }
    this._clearDecodeProbe();
    this._clearMotion();
    this._stopFilling();
    this._later?.();
    this._later = null;
    this._complete = false;
    this._startsAt = 0;

    const player = this._player;
    this._player = null;
    if (player) {
      try {
        player.pause();
        player.unload();
        player.detachMediaElement();
        player.destroy();
      } catch {
        // Already gone.
      }
    }

    this._srcFormat = null;
    if (this._srcRoute !== null) {
      this._srcRoute = null;
      this._video.removeAttribute("src");
      this._video.load();
    }
  }
}
