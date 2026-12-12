// Type declarations for the RN video module (plain JS,
// ./sevyn-video.js). Apps import the adapter from here; the host
// functions it calls are declared on the Sevyn global (see
// v2/shell/src/jsx.d.ts and v2/apps/src/jsx.d.ts).

/** videod's playback state for one open video. */
export type VideodState =
  "opened" | "playing" | "paused" | "buffering" | "ended" | "stopped";

export interface VideodStatus {
  /** videod's small integer id from open(); every verb takes it. */
  id: number;
  state: VideodState;
  /** True while playing or buffering (frames are being decoded). */
  playing: boolean;
  /** True while paused or freshly opened (paused at 0). */
  paused: boolean;
  /** True while a network stall holds the last frame (HLS). */
  buffering: boolean;
  ended: boolean;
  /** Daemon-reported position; this module keeps no clock. */
  currentTimeSec: number;
  /** Daemon-reported duration (0 when the container declares none). */
  durationSec: number;
  width: number;
  height: number;
  /** Decoded frames per second while playing (0 before playback). */
  fps: number;
  /** Video frames published to the SHM segment so far. */
  frames: number;
  /** 10 ms audio chunks written to the video-audio ring so far. */
  audioFrames: number;
  hasAudio: boolean;
  /**
   * Daemon-reported mute. A freshly opened video is unmuted;
   * callers that want silence setMuted(id, true) before play.
   */
  muted: boolean;
  /** Video codec name ("h264" / "vp8" / "vp9"), "" when unknown. */
  codec: string;
  /** The frame segment name ("/sevyn-video-<id>"), "" when unknown. */
  shm: string;
  /**
   * The live-video image source painting this video's frames:
   * `<Image source={status.liveSource} />`.
   */
  liveSource: string;
}

export interface VideodAdapter {
  /**
   * Open a video paused at 0. The URI is an absolute local path, a
   * file:// URI, or an http(s):// URI (HLS included). Rejects with
   * a VideodError carrying the daemon's stable code
   * (open-failed / no-video-stream / unsupported-codec /
   * too-many-videos) or bad-argument / video-unavailable.
   */
  open(uri: string): Promise<VideodStatus>;
  play(id: number): Promise<VideodStatus>;
  pause(id: number): Promise<VideodStatus>;
  seek(id: number, seconds: number): Promise<VideodStatus>;
  /**
   * Mute/unmute one open video (daemon SETMUTE). Resolves with the
   * full status, whose `muted` confirms what the daemon applied.
   * Rejects bad-argument for a non-boolean `muted`, before any I/O.
   */
  setMuted(id: number, muted: boolean): Promise<VideodStatus>;
  /** Stop frees the id; the resolved status is state "stopped". */
  stop(id: number): Promise<VideodStatus>;
  status(id: number): Promise<VideodStatus>;
  /**
   * The live-video image source for an open video
   * ("video:live:<id>"). Synchronous; throws a VideodError with
   * code bad-argument for a non-integer or non-positive id.
   */
  liveSource(id: number): string;
}

/** A rejected video call. `code` is stable — callers switch on it. */
export class VideodError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}

export const SevynVideo: VideodAdapter;
