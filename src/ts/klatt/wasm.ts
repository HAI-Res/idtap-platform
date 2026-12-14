/**
 * The voice's wasm build (HAI-Res/idtap-klatt at the commit in src/audioWorklets/KLATT_COMMIT, built by
 * scripts/build-klatt-wasm.sh). Its exports are the C API in idtap-klatt's include/idtap_klatt.h; sizes and
 * pointers are wasm32 numbers, and the int64 results are bigints.
 */
export interface KlattExports {
  memory: WebAssembly.Memory;
  idtap_klatt_alloc(n: number): number;
  idtap_klatt_dealloc(p: number, n: number): void;
  idtap_klatt_alloc_bytes(n: number): number;
  idtap_klatt_dealloc_bytes(p: number, n: number): void;
  idtap_klatt_last_error(buf: number, cap: number): number;
  idtap_klatt_render_rows(ctrl: number, frames: number, n: number, seed: number, out: number): number;
  idtap_klatt_sing_new(json: number, len: number): number;
  idtap_klatt_sing_from_rows(rows: number, frames: number, seed: number): number;
  idtap_klatt_sing_with_frames(frames: number, seed: number): number;
  /** The `_hop` calls take rows with `hop` samples a frame (HOP_5MS for the 5 ms models) instead of 441. */
  idtap_klatt_render_rows_hop(ctrl: number, frames: number, n: number, seed: number, hop: number, out: number): number;
  idtap_klatt_sing_from_rows_hop(rows: number, frames: number, seed: number, hop: number): number;
  idtap_klatt_sing_with_frames_hop(frames: number, seed: number, hop: number): number;
  idtap_klatt_sing_hop(s: number): number;
  idtap_klatt_sing_append(s: number, frames: number, n: number): bigint;
  idtap_klatt_sing_copy_frames(s: number, first: number, n: number, out: number): bigint;
  idtap_klatt_sing_free(s: number): void;
  idtap_klatt_sing_frames(s: number): number;
  idtap_klatt_sing_rows(s: number, out: number): number;
  idtap_klatt_sing_seek(s: number, seconds: number): number;
  idtap_klatt_sing_set_rate(s: number, speed: number, ratio: number): number;
  idtap_klatt_sing_render(s: number, out: number, n: number): number;
}

export const ROWS = 70;
/** Samples per frame of rows: 10 ms from the front end, 5.1 ms (196 frames a second) from the 5 ms models. */
export const HOP = 441;
export const HOP_5MS = 225;
/** Frames per chunk of rows handed to the audio thread: 1.1 MB, a fraction of a render quantum to copy. */
export const CHUNK_FRAMES = 2048;

/** A track's rows, frame-major (70 doubles per frame), in chunks of at most CHUNK_FRAMES frames. */
export interface TrackRows { frames: number; chunks: Float64Array[]; /** samples per frame; HOP when absent */ hop?: number }

export async function instantiateKlatt(bytes: ArrayBuffer): Promise<KlattExports> {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as unknown as KlattExports;
}

/**
 * The rows of a vocal track (JSON of a VocalTrack, src/ts/klatt/vocalTrack.ts), from the voice's front end.
 * The singer is freed before returning; the chunks are copies outside the wasm heap.
 */
export function trackRows(x: KlattExports, json: string, chunkFrames = CHUNK_FRAMES): TrackRows {
  const bytes = new TextEncoder().encode(json);
  const p = x.idtap_klatt_alloc_bytes(bytes.length);
  new Uint8Array(x.memory.buffer, p, bytes.length).set(bytes);
  const s = x.idtap_klatt_sing_new(p, bytes.length);
  x.idtap_klatt_dealloc_bytes(p, bytes.length);
  if (!s) {
    const eb = x.idtap_klatt_alloc_bytes(512);
    const len = x.idtap_klatt_last_error(eb, 512);
    const msg = new TextDecoder().decode(new Uint8Array(x.memory.buffer, eb, len).slice());
    x.idtap_klatt_dealloc_bytes(eb, 512);
    throw new Error(msg);
  }
  const frames = x.idtap_klatt_sing_frames(s);
  const buf = x.idtap_klatt_alloc(ROWS * chunkFrames);
  const chunks: Float64Array[] = [];
  try {
    for (let first = 0; first < frames; first += chunkFrames) {
      const n = Number(x.idtap_klatt_sing_copy_frames(s, first, chunkFrames, buf));
      if (n <= 0) throw new Error(`idtap_klatt_sing_copy_frames: ${n} at frame ${first} of ${frames}`);
      chunks.push(new Float64Array(x.memory.buffer, buf, ROWS * n).slice());
    }
  } finally {
    x.idtap_klatt_dealloc(buf, ROWS * chunkFrames);
    x.idtap_klatt_sing_free(s);
  }
  return { frames, chunks };
}
