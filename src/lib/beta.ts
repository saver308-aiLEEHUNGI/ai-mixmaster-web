/** AI MIX MASTERING 무료 오픈 베타 · 요금제 상수 (미니앱 app.py 와 동일 값) */

export const BETA = {
  name: "무료 오픈 베타",
  from: "2026-12-16",
  to: "2027-02-28",
  songs_per_month: 5,
  all_features: true,
  note: "2026-12-16 ~ 2027-02-28 · 월 5곡 무료 · 전문가 스튜디오(스템 믹싱) 전 기능 개방",
} as const;

export const PLANS = {
  free: { id: "free", monthly: 2, total: 2, price: "$0", krw: "₩0" },
  starter: { id: "starter", monthly: 30, total: 30, price: "$4.90", krw: "₩6,900" },
  pro: { id: "pro", monthly: 80, total: 80, price: "$9.90", krw: "₩12,900" },
} as const;

/**
 * ⑪ 유료 결제 도입 여부. 결제 기능을 붙이기 전에는(BETA.to 날짜가 지나도)
 * 요금제가 조용히 Free 2곡·16bit 로 바뀌지 않도록 베타 상태를 유지한다.
 * 결제를 붙일 때 이 값을 true 로 바꾸고 BETA.to 를 실제 종료일로 맞춘다.
 */
export const PAYMENTS_OPEN = false;

export function betaActive(now = new Date()): boolean {
  if (!PAYMENTS_OPEN) return true;
  const k = new Date(now.getTime() + 9 * 3600 * 1000);
  const ymd = `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")}`;
  return ymd >= BETA.from && ymd <= BETA.to;
}

/** 이번 달 허용 곡 수 — 베타 중 5곡, 베타 후 무료 2곡 */
export function monthLimit(now = new Date()): number {
  return betaActive(now) ? BETA.songs_per_month : PLANS.free.monthly;
}

/** 유료 전환 의향 설문 — 누적 2회 실행 뒤 3번째 실행 전에 1회 */
export const SURVEY_AFTER = 2;
export const SURVEY_REASONS: Record<"yes" | "no", string[]> = {
  yes: ["quality", "distribution", "price_value"],
  no: ["no_difference", "free_alternative", "rare_use_cost"],
};
export const SURVEY_PLANS = ["starter", "pro"] as const;

/** GPU 서버 황금 밸런스 프리셋 (미니앱 app.py PRESET) */
export const PRESET = {
  name: "황금 밸런스",
  summary:
    "보컬 +1.2dB · 반주 -0.6dB · 드럼 +0.4dB · 300Hz -1.2dB · 3.2kHz +0.8dB · 6.5kHz -1.0dB · 10.5kHz +1.5dB",
  stems: [
    { name: "vocals", gain_db: 1.2, label: "보컬", ui: "+1.2 dB" },
    { name: "drums", gain_db: 0.4, label: "드럼", ui: "+0.4 dB" },
    { name: "bass", gain_db: 0.0, label: "베이스", ui: "0.0 dB" },
    { name: "other", gain_db: -0.6, label: "반주", ui: "-0.6 dB" },
  ],
  eq: [
    { type: "high_pass", freq: 30, gain_db: 0.0, q: 0.707, ui: "30Hz 럼블 정리" },
    { type: "peak", freq: 300, gain_db: -1.2, q: 1.0, ui: "300Hz -1.2 dB" },
    { type: "peak", freq: 3200, gain_db: 0.8, q: 0.9, ui: "3.2kHz +0.8 dB" },
    { type: "peak", freq: 6500, gain_db: -1.0, q: 1.3, ui: "6.5kHz -1.0 dB" },
    { type: "high_shelf", freq: 10500, gain_db: 1.5, q: 0.7, ui: "10.5kHz +1.5 dB" },
  ],
  target_lufs: -14.0,
  true_peak_dbtp: -1.0,
  output_mode: "stream",
  phase_mode: "linear",
  multiband: { low: 3.5, mid: 3.0, high: 2.0 },
} as const;

export function presetForClient() {
  return {
    name: PRESET.name,
    summary: PRESET.summary,
    stems: PRESET.stems,
    eq: PRESET.eq,
    target_lufs: PRESET.target_lufs,
    true_peak_dbtp: PRESET.true_peak_dbtp,
  };
}
