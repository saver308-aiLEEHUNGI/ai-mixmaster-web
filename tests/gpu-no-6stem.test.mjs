// 2027-01-02 법무 차단선 — AI MIX MASTERING 공유 엔진 요청에서 Demucs htdemucs_6s(상업 라이선스 없음) 분리가 호출되지 않게 한다.
// 실행: npm test (= node --test tests/)
//   · 공유 엔진(audio-engine/master_pro)은 stems 게인이 0이 아니거나 뮤트/팬이 있거나 add_instruments 가 있으면
//     separate_six_stems(htdemucs_6s)를 호출한다 → gpu-params 가 워커로 보내는 요청은 항상 무변화 스템(0 dB)·악기 추가 없음.
//   · 화면 문구에는 '공연권료 0원'·'6스템' 노출이 없어야 한다(수정 불필요 판단의 근거 유지).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const gpu = read("src/lib/gpu-params.ts");
const app = read("public/app.html");

test("gpu-params — 워커로 보내는 stems 는 항상 0 dB·뮤트 없음·팬 0 (6스템 분리 트리거 제거)", () => {
  assert.ok(gpu.includes('stems: UI_STEM_NAMES.map((name) => ({ name, gain_db: 0, muted: false, pan: 0 })),'), "기본값 요청도 0 dB 스템으로 보내야 한다");
  assert.ok(gpu.includes("const stems: WorkerRenderParams[\"stems\"] = UI_STEM_NAMES.map((name) => ({")); 
  assert.ok(gpu.includes("gain_db: 0,\n    muted: false,\n    pan: 0,"));
  // 화면 대역 게인·프리셋 6스템 게인을 워커로 다시 보내면 실패
  assert.equal(gpu.includes("PRESET.stems.map"), false, "프리셋 6스템 게인을 워커로 보내면 htdemucs_6s 가 실행됩니다");
  assert.equal(/stems\s*[:=][^\n]*s\.stems/.test(gpu), false, "화면 stems 배열을 워커 게인으로 옮기면 안 됩니다");
  assert.equal(/gain_db:\s*s\.stems/.test(gpu), false);
});

test("gpu-params — add_instruments 는 항상 빈 목록 (있으면 엔진이 6스템 분리를 호출)", () => {
  assert.ok(gpu.includes("const addInstruments: string[] = [];"));
  assert.equal(gpu.includes("addInstruments.push"), false, "세션 악기를 add_instruments 로 보내면 6스템 분리가 실행됩니다");
  assert.ok(gpu.includes("add_instruments: addInstruments,"));
  assert.ok(gpu.includes("add_instruments: [],"));
});

test("화면 문구 — '공연권료 0원'·'6스템'·'6-stem' 판매·보장 문구 없음(수정 불필요 근거)", () => {
  const code = app.replace(/<!--[\s\S]*?-->/g, "");
  assert.equal(/공연권료[^\n]{0,12}0원/.test(code), false);
  assert.equal(/6스템\s*(마스터링|밸런서|자동 분리)/.test(code), false);
  assert.equal(/6-stem/i.test(code), false);
  // 화면 표기는 4스템(대역별) 밸런서 — 실제 스템 분리 아님을 밝힌다
  assert.ok(code.includes("대역별 밸런서 (베타)"));
  assert.ok(code.includes("실제 스템 분리 아님"));
});

test("GPU 안내 — 세션 악기·대역별 밸런서는 GPU 결과 미포함 안내, '스템을 나눈다' 문구 제거", () => {
  assert.ok(app.includes("Match EQ · AI 세션 악기는 브라우저 렌더에만 적용되며 GPU 서버 처리에는 반영되지 않습니다."));
  assert.ok(app.includes("Match EQ · AI session instruments apply only to browser rendering"));
  assert.equal(/gpu\.msg\.processing[^\n]*스템을 나누/.test(app), false);
  assert.equal(/gpu\.msg\.processing[^\n]*splitting stems/.test(app), false);
  assert.ok(app.includes('"gpu.msg.processing": "GPU 서버가 지금 화면 설정대로 마스터링하는 중… {elapsed}"'));
});
