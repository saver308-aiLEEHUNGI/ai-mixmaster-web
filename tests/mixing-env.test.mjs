// AI MIX MASTERING — 음량 맞춤 A/B · 4대 환경 가상 청음 모듈/화면 시험
// 실행: npm test  (= node --test tests/)
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const MixingEnv = require(join(here, "../public/js/mixing-env.js"));
const appHtml = readFileSync(join(here, "../public/app.html"), "utf8");

test("4대 환경 프리셋 — 순서와 라벨", () => {
  assert.deepEqual(MixingEnv.ORDER, ["orig", "phone", "car", "bt"]);
  assert.equal(MixingEnv.ENV_PRESETS.orig.label, "원음 (기본)");
  assert.match(MixingEnv.ENV_PRESETS.phone.label, /스마트폰 스피커/);
  assert.match(MixingEnv.ENV_PRESETS.car.label, /승용차 카오디오/);
  assert.match(MixingEnv.ENV_PRESETS.bt.label, /블루투스 이어폰/);
  assert.equal(MixingEnv.getPreset("studio").id, "orig"); // 예전 저장값 안전 매핑
  assert.equal(MixingEnv.normalizeEnv("stream"), "bt");
  assert.equal(MixingEnv.FAIR_AB_NOTE, "커져서 좋아 보이는 착각 없이 순수 음질 차이만 듣기");
});

test("환경 필터 파라미터가 브리프 범위와 일치한다", () => {
  const phone = MixingEnv.ENV_PRESETS.phone;
  assert.equal(phone.mono, true);
  const hp = phone.filters.find((f) => f.type === "highpass");
  assert.ok(hp && hp.freq >= 280 && hp.freq <= 340);
  assert.ok(Math.abs(hp.q - MixingEnv.BUTTERWORTH_Q_DB) < 1e-9);
  const pk = phone.filters.find((f) => f.type === "peaking");
  assert.ok(pk && pk.freq >= 1500 && pk.freq <= 3000 && pk.gain > 0 && pk.gain <= 4);

  const car = MixingEnv.ENV_PRESETS.car;
  const res = car.filters.find((f) => f.type === "peaking" && f.freq >= 80 && f.freq <= 140);
  assert.ok(res && res.gain > 2);
  const warm = car.filters.find((f) => f.freq >= 180 && f.freq <= 320 && f.type === "peaking");
  assert.ok(warm && warm.gain > 0 && warm.gain < 2);
  const roll = car.filters.find((f) => f.type === "highshelf" && f.gain < 0);
  assert.ok(roll && roll.freq >= 5000);

  const bt = MixingEnv.ENV_PRESETS.bt;
  assert.ok(bt.filters.some((f) => f.type === "highpass" && f.freq <= 40));
  assert.ok(bt.filters.some((f) => f.type === "lowshelf" && f.gain > 0));
  assert.ok(bt.filters.some((f) => f.type === "highshelf" && f.gain > 0));
});

test("음량 맞춤 A/B 게인 — 큰 쪽만 감쇠 · 없으면 0 dB · 최대 -24 dB", () => {
  const g = MixingEnv.loudnessMatchGains(-17, -14, true);
  assert.equal(g.applied, true);
  assert.equal(g.before, 1);
  assert.ok(Math.abs(g.after - Math.pow(10, -3 / 20)) < 1e-9);
  const g2 = MixingEnv.loudnessMatchGains(-11, -14, true);
  assert.equal(g2.after, 1);
  assert.ok(Math.abs(g2.before - Math.pow(10, -3 / 20)) < 1e-9);
  const off = MixingEnv.loudnessMatchGains(-17, -14, false);
  assert.deepEqual([off.before, off.after, off.applied], [1, 1, false]);
  for (const [a, b] of [[null, -14], [-14, undefined], [NaN, -14], [0, -14]]) {
    const x = MixingEnv.loudnessMatchGains(a, b, true);
    assert.deepEqual([x.before, x.after, x.applied, x.reason], [1, 1, false, "no-data"]);
  }
  const huge = MixingEnv.loudnessMatchGains(-40, -10, true);
  assert.ok(Math.abs(huge.after - Math.pow(10, -24 / 20)) < 1e-9);
});

function mockAc() {
  const created = { gain: [], biquad: [], splitter: [] };
  const mk = (tag) => ({
    tag,
    connects: [],
    connect(dest, out, inp) {
      this.connects.push({ dest, out, inp });
    },
  });
  return {
    created,
    ac: {
      createGain() {
        const n = mk("gain");
        n.gain = { value: 1 };
        created.gain.push(n);
        return n;
      },
      createBiquadFilter() {
        const n = mk("biquad");
        n.type = "lowpass";
        n.frequency = { value: 350 };
        n.Q = { value: 1 };
        n.gain = { value: 0 };
        created.biquad.push(n);
        return n;
      },
      createChannelSplitter(ch) {
        const n = mk("splitter");
        n.channels = ch;
        created.splitter.push(n);
        return n;
      },
    },
  };
}

test("buildEnvChain — orig 바이패스 / phone 모노+2필터 / car 3필터 / bt 3필터가 실제 노드에 설정된다", () => {
  // orig — 필터 0, input→dest 직결
  {
    const { ac, created } = mockAc();
    const input = { connects: [], connect(d, o, i) { this.connects.push({ dest: d, out: o, inp: i }); } };
    const dest = { connects: [], connect() {} };
    MixingEnv.buildEnvChain(ac, input, dest, "orig");
    assert.equal(created.biquad.length, 0);
    assert.equal(created.splitter.length, 0);
    assert.equal(input.connects[0].dest, dest);
  }
  // phone — 모노 합산 + 320Hz HPF + 2.2kHz +2.5dB
  {
    const { ac, created } = mockAc();
    const input = { connects: [], connect(d, o, i) { this.connects.push({ dest: d, out: o, inp: i }); } };
    const dest = { connects: [], connect() {} };
    const built = MixingEnv.buildEnvChain(ac, input, dest, "phone");
    assert.equal(created.splitter.length, 1);
    assert.equal(created.splitter[0].channels, 2);
    const half = created.gain.filter((g) => g.gain.value === 0.5);
    assert.equal(half.length, 2);
    assert.equal(half[0].connects[0].dest, half[1].connects[0].dest); // 같은 mono 합산 노드
    assert.equal(created.biquad.length, 2);
    assert.equal(created.biquad[0].type, "highpass");
    assert.equal(created.biquad[0].frequency.value, 320);
    assert.equal(created.biquad[1].type, "peaking");
    assert.equal(created.biquad[1].frequency.value, 2200);
    assert.equal(created.biquad[1].gain.value, 2.5);
    assert.ok(created.biquad[1].connects.some((c) => c.dest === dest));
    assert.equal(built.filters.length, 2);
  }
  for (const env of ["car", "bt"]) {
    const { ac, created } = mockAc();
    const input = { connects: [], connect(d, o, i) { this.connects.push({ dest: d, out: o, inp: i }); } };
    const dest = { connects: [], connect() {} };
    const preset = MixingEnv.ENV_PRESETS[env];
    MixingEnv.buildEnvChain(ac, input, dest, env);
    assert.equal(created.biquad.length, preset.filters.length);
    preset.filters.forEach((spec, i) => {
      assert.equal(created.biquad[i].type, spec.type);
      assert.equal(created.biquad[i].frequency.value, spec.freq);
      if (spec.gain !== undefined) assert.equal(created.biquad[i].gain.value, spec.gain);
    });
    assert.ok(created.biquad[created.biquad.length - 1].connects.some((c) => c.dest === dest));
  }
});

test("app.html — 공용 모듈 로드 · 새 4환경 버튼 · 음량 맞춤 A/B 토글 · 안내 1줄이 실제로 들어 있다", () => {
  assert.ok(appHtml.includes('<script src="/js/mixing-env.js"></script>'));
  // 두 미리듣기 패널(1단계·3단계) 모두 새 4환경 칩
  assert.equal((appHtml.match(/data-env="orig"/g) || []).length, 2);
  assert.equal((appHtml.match(/data-env="phone"/g) || []).length, 2);
  assert.equal((appHtml.match(/data-env="car"/g) || []).length, 2);
  assert.equal((appHtml.match(/data-env="bt"/g) || []).length, 2);
  assert.ok(!appHtml.includes('data-env="studio"'));
  assert.ok(!appHtml.includes('data-env="stream"'));
  // 토글 라벨 · 공정 비교 안내문 (5개국어 키 포함)
  assert.ok(appHtml.includes('data-i18n="tp.lm">음량 맞춤 A/B<'));
  assert.ok(appHtml.includes('data-i18n="tp.lmFair"'));
  assert.ok(appHtml.includes("커져서 좋아 보이는 착각 없이 순수 음질 차이만 듣기"));
  // GPU 결과 카드의 A/B + 음량 맞춤 + 4대 환경 청음
  assert.ok(appHtml.includes('id="gpuAbA"') && appHtml.includes('id="gpuLm"') && appHtml.includes('id="gpuEnvBar"'));
  assert.ok(appHtml.includes("window.MixingEnv.loudnessMatchGains"));
  assert.ok(appHtml.includes("window.MixingEnv.buildEnvChain"));
  assert.ok(appHtml.includes("function gpuSetEnv"));
  // 옛 스트림 환경 전용 코드가 남아 있지 않음
  assert.ok(!appHtml.includes("env.status.stream"));
});
