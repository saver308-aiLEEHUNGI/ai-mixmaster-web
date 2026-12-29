// AI MIX MASTERING — 3단계 「저장 전 비교 듣기」(#saveAbBox) 마크업·순서·i18n 시험
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const appHtml = readFileSync(join(here, "../public/app.html"), "utf8");

function loadI18N() {
  const i = appHtml.indexOf("var I18N = {");
  const j = appHtml.indexOf("{", i);
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let k = j; k < appHtml.length; k++) {
    const c = appHtml[k];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") depth++; else if (c === "}") { depth--; if (depth === 0) { end = k + 1; break; } }
  }
  return vm.runInNewContext("(" + appHtml.slice(j, end) + ")");
}

test("saveAbBox — #savePanel 안에서 .save-actions(#dlBtn) 바로 위에 있다", () => {
  const savePanelStart = appHtml.indexOf('id="savePanel"');
  const boxIdx = appHtml.indexOf('id="saveAbBox"');
  const actionsIdx = appHtml.indexOf('<div class="save-actions">', savePanelStart);
  assert.ok(savePanelStart >= 0 && boxIdx > savePanelStart && actionsIdx > boxIdx);
  // 사이에 다른 블록 없음 — 닫는 태그 다음 바로 save-actions
  const between = appHtml.slice(appHtml.indexOf('id="saveAbBox"'), actionsIdx);
  assert.ok(/<\/div>\s*$/.test(between.trim()), "saveAbBox 와 save-actions 사이에 다른 요소가 끼면 안 됨");
  assert.ok(appHtml.indexOf('id="dlBtn"', actionsIdx) > actionsIdx);
});

test("A/B 버튼 2열 그리드 · 라벨 · 재생·탐색·음량 배지 요소", () => {
  assert.ok(appHtml.includes(".sab-grid{ display:grid; grid-template-columns:1fr 1fr; gap:8px; }"));
  assert.ok(appHtml.includes('id="sabA" aria-pressed="false" disabled data-i18n="sab.abA">A · 원본 들어보기<'));
  assert.ok(appHtml.includes('id="sabB" class="on-b" aria-pressed="true" disabled data-i18n="sab.abB">B · 저장 전 들어보기<'));
  for (const id of ["sabPlay", "sabSeekBar", "sabCurTime", "sabDurTime", "sabLmSw", "sabLmNote", "sabStatus"]) {
    assert.ok(appHtml.includes(`id="${id}"`), id);
  }
  // 기존 재생 엔진과 동기화 목록에 포함
  assert.ok(appHtml.includes("var playIds = ['playBtn', 'svPlayBtn', 'sabPlay'];"));
  assert.ok(appHtml.includes("var seekIds = ['seekBar', 'svSeekBar', 'sabSeekBar'];"));
  assert.ok(appHtml.includes("['sabA', 'orig'], ['sabB', 'mast']"));
  assert.ok(appHtml.includes("var lmIds = ['lmSw', 'svLmSw', 'sabLmSw'];"));
  assert.ok(appHtml.includes("var aIds = ['abA', 'svAbA', 'sabA'], bIds = ['abB', 'svAbB', 'sabB'];"));
  // 들어보기 버튼 — 정지 중에 누르면 그 소리를 바로 재생, 곡이 없을 때는 disabled
  assert.ok(appHtml.includes("var listenIds = ['sabA', 'sabB'];"));
  assert.ok(appHtml.includes("'sabPlay','sabSeekBar','sabA','sabB','renderBtn'"));
  // 렌더 완료 시 B 자동 선택
  assert.ok(appHtml.includes("/* 렌더 완료 후에는 자동으로 B · 저장 전 들어보기(완성본)를 선택한다 */\n      setAB('mast');"));
  // 설정 변경(stale)·게스트 문구 분기 · 가상 청음 안내
  assert.ok(appHtml.includes("key = 'sab.status.stale'"));
  assert.ok(appHtml.includes("key = 'sab.status.readyGuest'"));
  assert.ok(appHtml.includes('id="sabEnvNote"'));
  assert.ok(appHtml.includes("en.textContent = t('sab.envNote', { env: t('env.' + env) });"));
});

test("GPU 결과 카드도 같은 라벨·2열 그리드", () => {
  assert.ok(appHtml.includes("ab-switch gpu-ab-grid"));
  assert.ok(appHtml.includes("esc(tt('sab.abA'))"));
  assert.ok(appHtml.includes("esc(tt('sab.abB'))"));
  assert.ok(appHtml.includes(".gpu-ab-grid{ display:grid; grid-template-columns:1fr 1fr; gap:8px;"));
});

test("i18n — 5개국어 키 parity + 새 sab.* 13키 · 비한국어 한글 0", () => {
  const I = loadI18N();
  const langs = Object.keys(I);
  assert.deepEqual(langs.sort(), ["en", "es", "ja", "ko", "zh"]);
  const base = Object.keys(I.ko).sort();
  const NEW = ["sab.title", "sab.abA", "sab.abB", "sab.play", "sab.pause", "sab.seek", "sab.lm", "sab.lm.on", "sab.lm.off", "sab.status.idle", "sab.status.preview", "sab.status.busy", "sab.status.ready", "sab.status.stale", "sab.status.readyGuest", "sab.envNote"];
  for (const l of langs) {
    assert.deepEqual(Object.keys(I[l]).sort(), base, l + " 키 parity");
    for (const k of NEW) {
      assert.ok(typeof I[l][k] === "string" && I[l][k].length > 0, `${l} ${k}`);
      if (l !== "ko") assert.ok(!/[\uAC00-\uD7A3]/.test(I[l][k]), `${l} ${k} 한글 혼입`);
    }
  }
  assert.equal(I.ko["sab.abA"], "A · 원본 들어보기");
  assert.equal(I.ko["sab.abB"], "B · 저장 전 들어보기");
  assert.equal(I.en["sab.abB"], "B · Hear final master");
  assert.equal(I.zh["sab.abB"], "B · 试听成品");
  assert.equal(I.ja["sab.abB"], "B · 完成版を聴く");
  assert.equal(I.es["sab.abB"], "B · Escuchar máster final");
});

test("새로고침 후 음량 맞춤 스위치(lmSw/svLmSw)도 updateLmNote 가 함께 동기화", () => {
  const i = appHtml.indexOf("function updateLmNote(){");
  const j = appHtml.indexOf("\nfunction ", i + 10);
  const body = appHtml.slice(i, j);
  assert.ok(body.includes("var swIds = ['lmSw', 'svLmSw'];"));
  assert.ok(body.includes("sw.className = 'sw' + (S.loudMatch ? ' on' : '');"));
  assert.ok(body.includes("document.getElementById('sabLmState')") || body.includes("el('sabLmState')"));
});
