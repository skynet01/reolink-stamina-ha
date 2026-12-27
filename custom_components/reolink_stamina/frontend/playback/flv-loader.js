/**
 * Reading the recorder's stream for the demuxer, with its opening kept in one piece.
 *
 * A recorder describes the picture in the first few hundred bytes and the sound only after the
 * first whole picture, 15 to 80 KB later. The demuxer opens a decoder for each as it hears of
 * it, and a browser refuses the second one once the first has started. Whether that happened
 * came down to where the network cut the stream, and it did to about one clip in five.
 *
 * So the first bytes are held until both have been described, and handed over together. The
 * recorder sends that much in a burst, so nothing is waited for that would have been shown.
 */

const FLV_HEADER = 13;
const TAG_HEADER = 11;
const TAG_TRAILER = 4;
const TAG_AUDIO = 8;
const TAG_VIDEO = 9;

/** This many pictures without any sound is a recording that has none. */
const SILENT_AFTER = 8;
/** However slowly it arrives, a stream that is playable is not held longer than this. */
const HOLD_MS = 700;

/** Whether these first bytes describe everything the recording holds, or never will. */
export function describesAllTracks(bytes) {
  if (bytes.length < 3) return false;
  if (bytes[0] !== 0x46 || bytes[1] !== 0x4c || bytes[2] !== 0x56) return true; // not FLV
  let video = 0;
  let audio = false;
  for (let at = FLV_HEADER; at + TAG_HEADER <= bytes.length; ) {
    const size = (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const end = at + TAG_HEADER + size + TAG_TRAILER;
    if (end > bytes.length) return false;
    audio ||= bytes[at] === TAG_AUDIO;
    if (bytes[at] === TAG_VIDEO) video += 1;
    if (video > (audio ? 0 : SILENT_AFTER)) return true;
    at = end;
  }
  return false;
}

/** The loader class for `customLoader`, built on the demuxer's own base class. */
export function flvLoader({ BaseLoader, LoaderErrors, LoaderStatus }) {
  return class FlvLoader extends BaseLoader {
    constructor() {
      super("reolink-flv-loader");
      this._control = new AbortController();
      this._sent = 0;
      /** The opening bytes, and how much of the room is taken. Null once handed over. */
      this._held = new Uint8Array(1 << 16);
      this._heldLength = 0;
      this._holdTimer = null;
    }

    destroy() {
      this.abort();
      super.destroy();
    }

    async open(source, range) {
      this._from = range.from;
      this._status = LoaderStatus.kConnecting;
      const { signal } = this._control;
      try {
        const answer = await fetch(source.url, { signal });
        if (!answer.ok) {
          this._fail(LoaderErrors.HTTP_STATUS_CODE_INVALID, {
            code: answer.status,
            msg: answer.statusText,
          });
          return;
        }
        this._status = LoaderStatus.kBuffering;
        const reader = answer.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (signal.aborted) return;
          if (done) break;
          this._take(value);
        }
        this._release();
        this._status = LoaderStatus.kComplete;
        this._onComplete?.(this._from, this._from + this._sent - 1);
      } catch (error) {
        if (signal.aborted) return;
        this._fail(LoaderErrors.EXCEPTION, { code: -1, msg: error?.message || String(error) });
      }
    }

    /** Let go of the recorder at once: it serves only so many recordings at a time. */
    abort() {
      clearTimeout(this._holdTimer);
      this._held = null;
      this._status = LoaderStatus.kComplete;
      this._control.abort();
    }

    _take(bytes) {
      if (!this._held) {
        this._send(bytes);
        return;
      }
      const length = this._heldLength + bytes.length;
      if (length > this._held.length) {
        const roomier = new Uint8Array(length * 2);
        roomier.set(this._held.subarray(0, this._heldLength));
        this._held = roomier;
      }
      this._held.set(bytes, this._heldLength);
      this._heldLength = length;
      this._holdTimer ??= setTimeout(() => this._release(), HOLD_MS);
      if (describesAllTracks(this._held.subarray(0, length))) this._release();
    }

    _release() {
      clearTimeout(this._holdTimer);
      const held = this._held;
      this._held = null;
      if (held && this._heldLength) this._send(held.subarray(0, this._heldLength));
    }

    _send(bytes) {
      const at = this._from + this._sent;
      this._sent += bytes.length;
      const { buffer, byteOffset, byteLength } = bytes;
      const whole = byteOffset === 0 && byteLength === buffer.byteLength;
      this._onDataArrival?.(whole ? buffer : bytes.slice().buffer, at, this._sent);
    }

    _fail(type, info) {
      clearTimeout(this._holdTimer);
      this._held = null;
      this._status = LoaderStatus.kError;
      this._onError?.(type, info);
    }
  };
}
