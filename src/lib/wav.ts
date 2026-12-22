/**
 * WAV(RIFF) 헤더 해석 — 업로드 파일의 곡 길이·형식을 서버에서 검증한다 (출시 조건 2).
 *   · RIFF/WAVE 시그니처
 *   · fmt 청크: 채널·샘플레이트·비트·byteRate
 *   · data 청크 크기 → 길이(초) = dataBytes / byteRate
 * 앞부분(수 KB)만 읽어 판단하며, 청크가 앞부분에 없으면 전체 크기로 근사한다.
 */

export interface WavHeaderInfo {
  riff: boolean;
  channels: number | null;
  sampleRate: number | null;
  bitsPerSample: number | null;
  byteRate: number | null;
  dataBytes: number | null;
  /** 곡 길이(초) — 계산할 수 없으면 null */
  durationSec: number | null;
}

function ascii(b: Uint8Array, off: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i += 1) s += String.fromCharCode(b[off + i] ?? 0);
  return s;
}

function u16(b: Uint8Array, off: number): number {
  return (b[off] ?? 0) | ((b[off + 1] ?? 0) << 8);
}

function u32(b: Uint8Array, off: number): number {
  return ((b[off] ?? 0) | ((b[off + 1] ?? 0) << 8) | ((b[off + 2] ?? 0) << 16)) + ((b[off + 3] ?? 0) * 0x1000000);
}

export function parseWavHeader(prefix: Uint8Array | null, totalSize: number): WavHeaderInfo {
  const out: WavHeaderInfo = {
    riff: false,
    channels: null,
    sampleRate: null,
    bitsPerSample: null,
    byteRate: null,
    dataBytes: null,
    durationSec: null,
  };
  if (!prefix || prefix.byteLength < 12) return out;
  if (ascii(prefix, 0, 4) !== "RIFF" || ascii(prefix, 8, 4) !== "WAVE") return out;
  out.riff = true;

  let off = 12;
  while (off + 8 <= prefix.byteLength) {
    const id = ascii(prefix, off, 4);
    const size = u32(prefix, off + 4);
    const body = off + 8;
    if (id === "fmt " && body + 16 <= prefix.byteLength) {
      out.channels = u16(prefix, body + 2) || null;
      out.sampleRate = u32(prefix, body + 4) || null;
      out.byteRate = u32(prefix, body + 8) || null;
      out.bitsPerSample = u16(prefix, body + 14) || null;
    } else if (id === "data") {
      /* 크기 0 또는 0xFFFFFFFF(스트리밍)면 남은 전체 크기로 본다 */
      if (size === 0 || size >= 0xffffffff) out.dataBytes = Math.max(0, totalSize - body);
      else out.dataBytes = size;
      break;
    }
    /* 청크 크기는 짝수 정렬(padding byte) */
    const step = 8 + size + (size & 1);
    if (step <= 8) break;
    off += step;
  }

  if (out.dataBytes === null) out.dataBytes = Math.max(0, totalSize - 44);
  if (out.byteRate && out.byteRate > 0 && out.dataBytes !== null) {
    out.durationSec = out.dataBytes / out.byteRate;
  }
  return out;
}
