/*
 * AI MIX MASTERING — 음량 맞춤 A/B · 4대 환경 가상 청음 공용 모듈
 *
 * 브리프(#3 · #2):
 *  - 원본/마스터의 평균 음량(LUFS 차이)을 GainNode 로 똑같이 맞춘 뒤 즉시 A/B 전환.
 *    큰 쪽만 -|Δ| dB 감쇠(부스트 없음, 최대 -24 dB). 값이 없으면 안전하게 0 dB(1.0).
 *  - 4대 환경 가상 청음(실시간 미리듣기 전용 · 저장 WAV 에는 0% 영향):
 *      orig  원음 (기본)        — 바이패스
 *      phone 📱 스마트폰 스피커   — 모노 합산 + 320Hz 고역통과 + 2.2kHz +2.5dB 강조
 *      car   🚗 승용차 카오디오   — 110Hz +3.5dB 공진 + 250Hz +1.2dB 웜 + 6.5kHz -3.5dB 롤오프
 *      bt    🎧 블루투스 이어폰   — 35Hz 초고역 정리 + 90Hz +2.5dB 저역 · 9kHz +2.5dB 고역(V자)
 *
 * 브라우저에서는 window.MixingEnv, node 테스트에서는 module.exports 로 쓴다.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MixingEnv = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /* Web Audio lowpass/highpass 의 Q 는 dB 단위 — 2차 버터워스(12dB/oct) = 20·log10(√½) */
  var BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);

  var ENV_PRESETS = {
    orig: {
      id: "orig",
      label: "원음 (기본)",
      description: "원음 (기본) · 필터 없이 결과물을 그대로 재생합니다",
      mono: false,
      filters: [],
    },
    phone: {
      id: "phone",
      label: "📱 스마트폰 스피커",
      description: "스마트폰 스피커 · 모노 합산 + 320Hz 고역통과 + 2.2kHz +2.5dB 강조",
      mono: true,
      filters: [
        { type: "highpass", freq: 320, q: BUTTERWORTH_Q_DB },
        { type: "peaking", freq: 2200, q: 1.0, gain: 2.5 },
      ],
    },
    car: {
      id: "car",
      label: "🚗 승용차 카오디오",
      description: "승용차 카오디오 · 110Hz +3.5dB 공진 + 250Hz +1.2dB 웜 + 6.5kHz -3.5dB 롤오프",
      mono: false,
      filters: [
        { type: "peaking", freq: 110, q: 1.2, gain: 3.5 },
        { type: "peaking", freq: 250, q: 0.8, gain: 1.2 },
        { type: "highshelf", freq: 6500, q: 0.7, gain: -3.5 },
      ],
    },
    bt: {
      id: "bt",
      label: "🎧 블루투스 이어폰",
      description: "블루투스 이어폰 · 35Hz 초저역 정리 + 90Hz +2.5dB 저역 · 9kHz +2.5dB 고역(V자형)",
      mono: false,
      filters: [
        { type: "highpass", freq: 35, q: BUTTERWORTH_Q_DB },
        { type: "lowshelf", freq: 90, q: 0.7, gain: 2.5 },
        { type: "highshelf", freq: 9000, q: 0.7, gain: 2.5 },
      ],
    },
  };

  var ORDER = ["orig", "phone", "car", "bt"];
  var FAIR_AB_NOTE = "커져서 좋아 보이는 착각 없이 순수 음질 차이만 듣기";

  /** 예전 저장값(studio/stream)과 알 수 없는 값을 안전하게 새 4환경으로 매핑 */
  function normalizeEnv(env) {
    if (env === "phone" || env === "car" || env === "bt" || env === "orig") return env;
    if (env === "stream") return "bt";
    return "orig";
  }

  function getPreset(env) {
    return ENV_PRESETS[normalizeEnv(env)];
  }

  /**
   * 서버 리포트/실측의 input_lufs · output_lufs(LUFS) 차이로 음량을 맞춘 선형 게인.
   *  - 큰 쪽만 -|Δ| dB 감쇠(부스트 없음 → 클리핑/과음압 없음), 최대 -24 dB
   *  - 값이 없거나 비정상이면 안전하게 0 dB(둘 다 1.0)
   */
  function loudnessMatchGains(inputLufs, outputLufs, enabled) {
    if (enabled === false) return { before: 1, after: 1, deltaDb: 0, applied: false, reason: "off" };
    var a = typeof inputLufs === "number" ? inputLufs : Number(inputLufs);
    var b = typeof outputLufs === "number" ? outputLufs : Number(outputLufs);
    if (inputLufs === null || inputLufs === undefined || outputLufs === null || outputLufs === undefined ||
        !isFinite(a) || !isFinite(b) || a === 0 || b === 0) {
      return { before: 1, after: 1, deltaDb: 0, applied: false, reason: "no-data" };
    }
    var delta = b - a;
    if (!isFinite(delta)) return { before: 1, after: 1, deltaDb: 0, applied: false, reason: "no-data" };
    if (Math.abs(delta) < 0.05) return { before: 1, after: 1, deltaDb: delta, applied: false, reason: "equal" };
    var cutDb = Math.max(-24, Math.min(0, -Math.abs(delta)));
    var g = Math.pow(10, cutDb / 20);
    if (delta > 0) return { before: 1, after: g, deltaDb: delta, applied: true, reason: "matched" };
    return { before: g, after: 1, deltaDb: delta, applied: true, reason: "matched" };
  }

  /**
   * input → (모노 합산 + BiquadFilter 체인) → dest.
   * 실제로 만든 노드 배열을 돌려준다(해제 시 disconnect 용). orig 는 필터 없이 직결.
   */
  function buildEnvChain(ac, input, dest, env) {
    var preset = getPreset(env);
    var nodes = [];
    var filters = [];
    var prev = input;
    if (preset.mono && typeof ac.createChannelSplitter === "function") {
      var split = ac.createChannelSplitter(2);
      var gL = ac.createGain(); gL.gain.value = 0.5;
      var gR = ac.createGain(); gR.gain.value = 0.5;
      var mono = ac.createGain();
      input.connect(split);
      split.connect(gL, 0);
      split.connect(gR, 1);
      gL.connect(mono);
      gR.connect(mono);
      nodes.push(split, gL, gR, mono);
      prev = mono;
    }
    for (var i = 0; i < preset.filters.length; i++) {
      var spec = preset.filters[i];
      var f = ac.createBiquadFilter();
      f.type = spec.type;
      f.frequency.value = spec.freq;
      if (spec.q !== undefined) f.Q.value = spec.q;
      if (spec.gain !== undefined) f.gain.value = spec.gain;
      prev.connect(f);
      prev = f;
      nodes.push(f);
      filters.push({ type: spec.type, freq: spec.freq, q: spec.q, gain: spec.gain, node: f });
    }
    prev.connect(dest);
    return { preset: preset, nodes: nodes, filters: filters };
  }

  function filterSummary(env) {
    var p = getPreset(env);
    if (!p.filters.length) return "바이패스(필터 없음)";
    var parts = [];
    for (var i = 0; i < p.filters.length; i++) {
      var f = p.filters[i];
      var hz = f.freq >= 1000 ? (Math.round(f.freq / 100) / 10) + "kHz" : f.freq + "Hz";
      parts.push(f.type + ":" + hz + (f.gain !== undefined ? " " + (f.gain > 0 ? "+" : "") + f.gain + "dB" : ""));
    }
    return (p.mono ? "모노 + " : "") + parts.join(" · ");
  }

  return {
    BUTTERWORTH_Q_DB: BUTTERWORTH_Q_DB,
    ENV_PRESETS: ENV_PRESETS,
    ORDER: ORDER,
    FAIR_AB_NOTE: FAIR_AB_NOTE,
    normalizeEnv: normalizeEnv,
    getPreset: getPreset,
    loudnessMatchGains: loudnessMatchGains,
    buildEnvChain: buildEnvChain,
    filterSummary: filterSummary,
  };
});
