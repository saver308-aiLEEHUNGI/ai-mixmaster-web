import { PRESET } from "./beta";

/**
 * 화면 설정(public/app.html · mini-apps/mastering-pro) → Modal GPU 워커
 * (`projects/k-aimusic-web/audio-engine/main.py` 의 ProcessRequest/RenderParams) 변환.
 *
 * 프런트는 지금 화면에 적용 중인 설정 스냅샷을 `settings` 로 보낸다. 여기서는
 * 값을 범위 안으로 clamp 하고, 워커가 아는 필드 이름·타입으로만 payload 를 만든다.
 * `settings` 가 없거나 비어 있으면 PRESET(황금 밸런스) 기본값으로 폴백한다.
 *
 * 워커(master_pro)가 지원하는 범위
 *   - genre(프리셋 이름), key_shift, target_lufs, true_peak_dbtp
 *   - eq_bands [{type, freq, gain_db, q}]  (type: high_pass | low_shelf | peak | high_shelf)
 *   - multiband {low, mid, high}  (컴프 비율)
 *   - phase_mode "linear" | "analog"  (analog = 소프트 새츄레이션 + 최소위상 EQ)
 *   - mode "simple"(스탠다드) | "master_pro"(전문가)
 *   - stems·add_instruments 는 스키마 호환용으로만 보낸다 — **항상 무변화(0 dB·뮤트 없음·팬 0)·빈 목록 고정**.
 *     2027-01-02 법무 차단선: 워커는 스템 게인이 0이 아니거나 뮤트/팬이 있거나 add_instruments 가 비어 있지 않으면
 *     Demucs htdemucs_6s(가중치 상업 라이선스 없음)로 6스템을 분리하므로(separate_six_stems) 값을 보내지 않는다.
 *     (스템 배열을 빈 배열로 보내면 워커가 기본 6스템 게인으로 폴백하므로 반드시 0 dB 배열을 보낸다)
 * 워커에 없어 보내지 않는 화면 설정: 스테레오 폭(master_pro 경로 미지원),
 * 새츄레이션 강도(analog/linear 이분법으로만 근사),
 * Match EQ(reference_url=null · match_strength=0.0 — GPU 워커 미지원),
 * 대역별 밸런서(화면 stems 는 주파수 대역 기준·실제 스템 분리 아님),
 * AI 세션 악기(화면 sessions — add_instruments 로 보내면 6스템 분리가 실행됨).
 */

const GENRE_LABEL: Record<string, string> = {
  kpop: "K-POP",
  ballad: "발라드",
  trot: "트로트",
  ccm: "CCM",
};

/** 화면 6밴드 EQ (public/app.html EQ_BANDS 와 같은 순서·주파수·Q) */
const UI_EQ: Array<{ type: "low_shelf" | "peak" | "high_shelf"; freq: number; q: number }> = [
  { type: "low_shelf", freq: 35, q: 0.7 },
  { type: "peak", freq: 110, q: 1.0 },
  { type: "peak", freq: 400, q: 0.9 },
  { type: "peak", freq: 2500, q: 1.1 },
  { type: "peak", freq: 6500, q: 2.2 },
  { type: "high_shelf", freq: 12000, q: 0.7 },
];

/** 화면 4스템 순서(보컬·드럼·베이스·기타) → 워커 스템 이름 */
const UI_STEM_NAMES = ["vocals", "drums", "bass", "guitar"] as const;

const SETTINGS_KEYS = [
  "master_mode", "genre", "key_shift", "target_lufs", "true_peak_dbtp",
  "eq_bands", "saturation", "multiband", "stereo_width", "stem_mode",
  "stems", "muted", "solo", "sessions", "bit", "sample_rate",
];

export interface NormalizedGpuSettings {
  master_mode: "standard" | "expert";
  genre: string; // 워커 프리셋 이름
  ui_genre: string;
  character: string;
  intensity: number;
  key_shift: number;
  target_lufs: number;
  true_peak_dbtp: number;
  eq_bands: number[] | null;
  saturation: number;
  multiband: number[] | null; // 화면 컴프 세기 % (0~100)
  stereo_width: number;
  stem_mode: boolean;
  stems: number[] | null; // dB
  muted: boolean[];
  solo: boolean[];
  sessions: Array<number | null>; // dB, null = 꺼짐
  bit: 16 | 24;
  sample_rate: 44100 | 48000;
}

export interface WorkerRenderParams {
  genre: string;
  key_shift: number;
  output_mode: string;
  target_lufs: number;
  true_peak_dbtp: number;
  eq_bands: Array<{ type: string; freq: number; gain_db: number; q: number }>;
  multiband: { low: number; mid: number; high: number };
  stems: Array<{ name: string; gain_db: number; muted: boolean; pan: number }>;
  quick_pro: null;
  add_instruments: string[];
  /** #1 구간별 호흡 다이내믹 마스터링 (엔진 기본 ON) */
  dynamic_breathing: boolean;
  /** #4 Suno 메탈릭 하쉬니스·먹먹함 적응형 다듬기 (엔진 기본 ON) */
  adaptive_cleanup: boolean;
  phase_mode: "linear" | "analog";
  reference_url: null;
  match_strength: number;
}

export interface WorkerRequest {
  mode: "simple" | "master_pro";
  params: WorkerRenderParams;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function num(v: unknown, fallback: number, lo: number, hi: number): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function round(v: number, digits = 2): number {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}

function numList(v: unknown, n: number): number[] | null {
  if (!Array.isArray(v) || v.length < n) return null;
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const x = typeof v[i] === "number" ? (v[i] as number) : parseFloat(String(v[i] ?? ""));
    if (!Number.isFinite(x)) return null;
    out.push(x);
  }
  return out;
}

function boolList(v: unknown, n: number): boolean[] | null {
  if (!Array.isArray(v) || v.length < n) return null;
  const out: boolean[] = [];
  for (let i = 0; i < n; i += 1) out.push(!!v[i]);
  return out;
}

/** 프런트가 보낸 settings 를 검증·clamp 해 정규화한다. 쓸 만한 값이 없으면 null. */
export function normalizeGpuSettings(raw: unknown): NormalizedGpuSettings | null {
  if (!isObj(raw)) return null;
  const hasAny = SETTINGS_KEYS.some((k) => raw[k] !== undefined && raw[k] !== null);
  if (!hasAny) return null;

  const uiGenre = String(raw.genre ?? "").trim().toLowerCase();
  const genreLabel = GENRE_LABEL[uiGenre] ?? "그 외";
  const eq = numList(raw.eq_bands, 6);
  const mb = numList(raw.multiband, 3);
  const stems = numList(raw.stems, 4);
  const muted = boolList(raw.muted, 4) ?? [false, false, false, false];
  const solo = boolList(raw.solo, 4) ?? [false, false, false, false];
  const sessionsRaw = Array.isArray(raw.sessions) ? raw.sessions.slice(0, 4) : [];
  const sessions: Array<number | null> = [];
  for (let i = 0; i < 4; i += 1) {
    const v = sessionsRaw[i];
    if (typeof v === "number" && Number.isFinite(v) && v > -59) sessions.push(Math.min(6, Math.max(-40, v)));
    else sessions.push(null);
  }

  const masterMode = String(raw.master_mode ?? raw.mode ?? "").toLowerCase();
  const bitRaw = Number(raw.bit);
  const srRaw = Number(raw.sample_rate);

  return {
    master_mode: masterMode === "standard" ? "standard" : "expert",
    genre: genreLabel,
    ui_genre: uiGenre || "unknown",
    character: String(raw.character ?? "").slice(0, 16),
    intensity: Math.round(num(raw.intensity, 60, 0, 100)),
    key_shift: round(num(raw.key_shift, 0, -3, 3), 2),
    target_lufs: round(num(raw.target_lufs, PRESET.target_lufs, -24, -6), 1),
    true_peak_dbtp: round(num(raw.true_peak_dbtp, PRESET.true_peak_dbtp, -3, -0.1), 2),
    eq_bands: eq ? eq.map((g) => round(Math.min(12, Math.max(-12, g)), 1)) : null,
    saturation: Math.round(num(raw.saturation, 0, 0, 100)),
    multiband: mb ? mb.map((p) => round(Math.min(100, Math.max(0, p)), 1)) : null,
    stereo_width: Math.round(num(raw.stereo_width, 100, 80, 150)),
    stem_mode: !!raw.stem_mode,
    stems: stems ? stems.map((g) => round(Math.min(6, Math.max(-30, g)), 1)) : null,
    muted,
    solo,
    sessions,
    bit: bitRaw === 16 ? 16 : 24,
    sample_rate: srRaw === 44100 ? 44100 : 48000,
  };
}

/** 화면 설정이 없을 때의 예전 기본값(황금 밸런스 프리셋) 그대로 */
function presetRequest(): WorkerRequest {
  return {
    mode: "master_pro",
    params: {
      genre: "그 외",
      key_shift: 0,
      output_mode: PRESET.output_mode,
      target_lufs: PRESET.target_lufs,
      true_peak_dbtp: PRESET.true_peak_dbtp,
      eq_bands: PRESET.eq.map((b) => ({ type: b.type, freq: b.freq, gain_db: b.gain_db, q: b.q })),
      multiband: { ...PRESET.multiband },
      /* 2027-01-02 법무 차단선 — 기본값 요청도 Demucs htdemucs_6s(상업 라이선스 없음) 분리를 부르지 않도록
         스템 게인 0(무변화)·악기 추가 없음으로 보낸다. (스템 배열이 비면 엔진이 기본 6스템 게인으로 되돌아가므로 비우면 안 된다) */
      stems: UI_STEM_NAMES.map((name) => ({ name, gain_db: 0, muted: false, pan: 0 })),
      quick_pro: null,
      add_instruments: [],
      dynamic_breathing: true,
      adaptive_cleanup: true,
      phase_mode: String(PRESET.phase_mode) === "analog" ? "analog" : "linear",
      reference_url: null,
      match_strength: 0.0,
    },
  };
}

/** 정규화된 설정(또는 원본 settings)으로 워커 mode·params 를 만든다. */
export function buildWorkerRequest(rawSettings: unknown): WorkerRequest {
  const s = normalizeGpuSettings(rawSettings);
  if (!s) return presetRequest();

  const mode: WorkerRequest["mode"] = s.master_mode === "standard" ? "simple" : "master_pro";

  // 6밴드 EQ: 화면에 없는 30Hz 하이패스 럼블 컷은 PRESET 과 같은 기본값으로 앞에 둔다.
  let eqBands: WorkerRenderParams["eq_bands"];
  if (s.eq_bands) {
    eqBands = [
      { type: "high_pass", freq: 30, gain_db: 0, q: 0.707 },
      ...UI_EQ.map((b, i) => ({ type: b.type, freq: b.freq, gain_db: s.eq_bands![i], q: b.q })),
    ];
  } else {
    eqBands = PRESET.eq.map((b) => ({ type: b.type, freq: b.freq, gain_db: b.gain_db, q: b.q }));
  }

  // 화면은 3밴드 컴프 "세기 %" — 워커는 비율(ratio). 웹 오디오 setCompParams 와 같은 1 + 5×세기.
  let multiband: WorkerRenderParams["multiband"];
  if (s.multiband) {
    const ratio = (pct: number) => round(1 + (pct / 100) * 5, 2);
    multiband = { low: ratio(s.multiband[0]), mid: ratio(s.multiband[1]), high: ratio(s.multiband[2]) };
  } else {
    multiband = { ...PRESET.multiband };
  }

  /* ⑨ 화면의 '대역별 밸런서'는 주파수 대역(700Hz~2.6kHz 등) 기준이고, GPU 워커의 stems 는
     Demucs 악기 분리(vocals·drums·bass·guitar) 기준이다. 뜻이 달라 화면 대역 게인·뮤트·솔로를
     악기 게인으로 보내지 않는다 — GPU 서버 처리에는 대역별 밸런서를 적용하지 않는다.
     (app.html GPU 미지원 안내에 '대역별 밸런서'로 표시. 악기 분리 스템 연동은 별도 과제)

     2027-01-02 법무 차단선 — 공유 엔진(kaim-audio-engine)의 master_pro(mastering) 체인은
     스템 게인이 0이 아니거나 뮤트/팬이 있거나 add_instruments 가 비어 있지 않으면
     Demucs htdemucs_6s(가중치 상업 라이선스 없음)로 6스템을 분리한다(separate_six_stems).
     → 워커에는 항상 무변화 스템(0 dB·뮤트 없음·팬 0)만, 악기 추가는 빈 목록으로 보낸다.
     (스템 배열을 빈 배열로 보내면 엔진이 기본 6스템 게인으로 폴백하므로 반드시 0 게인 배열을 보낸다)
     세션 악기·대역별 밸런서는 화면(브라우저)에서 계속 동작하고, GPU 렌더에서는 이 두 기능만 빠진다. */
  const stems: WorkerRenderParams["stems"] = UI_STEM_NAMES.map((name) => ({
    name,
    gain_db: 0,
    muted: false,
    pan: 0,
  }));

  /* 세션 악기(화면 sessions)도 보내지 않는다 — add_instruments 가 있으면 엔진이 6스템 분리를 호출한다 */
  const addInstruments: string[] = [];

  return {
    mode,
    params: {
      genre: s.genre,
      key_shift: s.key_shift,
      output_mode: PRESET.output_mode,
      target_lufs: s.target_lufs,
      true_peak_dbtp: s.true_peak_dbtp,
      eq_bands: eqBands,
      multiband,
      stems,
      quick_pro: null,
      add_instruments: addInstruments,
      dynamic_breathing: true,
      adaptive_cleanup: true,
      // 새츄레이션: 화면 안전 경고 기준(35%) 이상이면 워커의 아날로그 새츄레이션 경로를 쓴다.
      phase_mode: s.saturation >= 35 ? "analog" : "linear",
      reference_url: null,
      match_strength: 0.0,
    },
  };
}
