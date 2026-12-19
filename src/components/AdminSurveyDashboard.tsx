"use client";

import { useCallback, useEffect, useState } from "react";
import AdminCsDashboard from "./AdminCsDashboard";

interface Summary {
  ok: boolean;
  generated_at?: string;
  total?: number;
  willing_count?: number;
  unwilling_count?: number;
  willing_pct?: number;
  unwilling_pct?: number;
  reasons?: Record<string, number>;
  plans?: Record<string, number>;
  recent?: {
    at: string;
    willing: boolean;
    plan_choice: string | null;
    reasons: string[];
    comment: string | null;
    usage_count: number;
  }[];
  users?: number;
  runs?: number;
  run_kinds?: { gpu: number; local: number };
  code?: string;
  error?: string;
}

const REASON_LABEL: Record<string, string> = {
  quality: "음질이 만족스러워서",
  distribution: "유통사 규격·음압 체크를 한 번에 해결할 수 있어서",
  price_value: "월 1~2만 원대 적정 요금이면 시간 절약 가치가 있어서",
  no_difference: "원곡 대비 차이를 크게 못 느껴서",
  free_alternative: "다른 무료·저가 툴로도 충분하다고 느껴서",
  rare_use_cost: "가끔만 사용하거나 비용이 부담돼서",
};

const YES_REASONS = ["quality", "distribution", "price_value"];
const NO_REASONS = ["no_difference", "free_alternative", "rare_use_cost"];

function fmt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

export default function AdminSurveyDashboard() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [loginMsg, setLoginMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<Summary | null>(null);
  const [loadMsg, setLoadMsg] = useState("");
  const [token, setToken] = useState("");
  const [tab, setTab] = useState<"survey" | "cs">("survey");

  const loadSummary = useCallback(async (token: string) => {
    setLoadMsg("");
    try {
      const res = await fetch("/api/admin/survey-summary", {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const j = (await res.json()) as Summary;
      if (!res.ok || !j.ok) {
        if (j.code === "unauthorized") {
          localStorage.removeItem("aimm_session");
          setAuthed(false);
          setLoginMsg("로그인이 만료되었습니다. 다시 로그인해 주세요.");
          return;
        }
        setData(j);
        setAuthed(true);
        setLoadMsg(j.code === "admin_only" ? "관리자 계정(saver308@gmail.com)만 볼 수 있습니다." : j.error || "집계를 불러오지 못했습니다.");
        return;
      }
      setData(j);
      setAuthed(true);
    } catch (e) {
      setLoadMsg((e as Error).message || "네트워크 오류");
    }
  }, []);

  useEffect(() => {
    try {
      const raw = localStorage.getItem("aimm_session");
      if (raw) {
        const s = JSON.parse(raw) as { access_token?: string };
        if (s.access_token) {
          setAuthed(true);
          setToken(s.access_token);
          void loadSummary(s.access_token);
          return;
        }
      }
    } catch {
      /* ignore */
    }
    setAuthed(false);
  }, [loadSummary]);

  async function login() {
    const em = email.trim();
    if (!em || !pw) {
      setLoginMsg("이메일과 비밀번호를 입력해 주세요.");
      return;
    }
    setBusy(true);
    setLoginMsg("");
    try {
      const cfg = (await fetch("/api/client-config").then((r) => r.json())) as { url: string; anonKey: string };
      const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: { apikey: cfg.anonKey, "content-type": "application/json" },
        body: JSON.stringify({ email: em, password: pw }),
      });
      const j = await res.json();
      if (!res.ok || !j.access_token) {
        setLoginMsg(j.error_description || j.msg || "로그인하지 못했습니다.");
        setBusy(false);
        return;
      }
      const session = {
        access_token: j.access_token,
        refresh_token: j.refresh_token,
        expires_at: Date.now() + (j.expires_in ? j.expires_in * 1000 : 0),
        user: { id: j.user?.id, email: j.user?.email, created_at: j.user?.created_at },
      };
      localStorage.setItem("aimm_session", JSON.stringify(session));
      setToken(j.access_token);
      setPw("");
      setAuthed(true);
      await loadSummary(j.access_token);
    } catch (e) {
      setLoginMsg((e as Error).message || "네트워크 오류");
    } finally {
      setBusy(false);
    }
  }

  function logout() {
    localStorage.removeItem("aimm_session");
    setAuthed(false);
    setToken("");
    setData(null);
    setEmail("");
    setPw("");
    setLoadMsg("");
  }

  async function refresh() {
    try {
      const raw = localStorage.getItem("aimm_session");
      if (!raw) return;
      const s = JSON.parse(raw) as { access_token?: string };
      if (s.access_token) await loadSummary(s.access_token);
    } catch {
      /* ignore */
    }
  }

  return (
    <main className="wrap">
      <div className="row" style={{ marginBottom: 12 }}>
        <div>
          <h1>📊 AI MIX MASTERING 설문 집계</h1>
          <p className="sub" style={{ margin: 0 }}>
            관리자 전용 · saver308@gmail.com · 회원 화면에는 노출되지 않습니다
          </p>
        </div>
        <span className="spacer" />
        <a href="/">← AI MIX MASTERING</a>
      </div>

      {authed === null && <div className="card">확인 중…</div>}

      {authed === false && (
        <div className="card" style={{ maxWidth: 440 }}>
          <h2>관리자 로그인</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void login();
            }}
          >
            <label htmlFor="admin-email">이메일</label>
            <input
              id="admin-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="saver308@gmail.com"
            />
            <label htmlFor="admin-pw">비밀번호</label>
            <input
              id="admin-pw"
              type="password"
              autoComplete="current-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
            />
            <div className="msg err">{loginMsg}</div>
            <button type="submit" className="primary" style={{ width: "100%", marginTop: 8 }} disabled={busy}>
              {busy ? "로그인 중…" : "로그인"}
            </button>
          </form>
        </div>
      )}

      {authed === true && (
        <>
          <div className="row" style={{ marginBottom: 12 }}>
            <span className="sub" style={{ margin: 0 }}>
              {data?.generated_at ? `기준 시각 ${fmt(data.generated_at)}` : ""}
            </span>
            <span className="spacer" />
            <button type="button" onClick={() => void refresh()}>
              새로고침
            </button>
            <button type="button" onClick={logout}>
              로그아웃
            </button>
          </div>
          <div className="row" style={{ marginBottom: 12 }}>
            <button
              type="button"
              onClick={() => setTab("survey")}
              style={
                tab === "survey"
                  ? { borderColor: "var(--gold)", color: "var(--gold-2)", background: "rgba(226,183,106,.14)" }
                  : undefined
              }
            >
              📊 설문 집계
            </button>
            <button
              type="button"
              onClick={() => setTab("cs")}
              style={
                tab === "cs"
                  ? { borderColor: "var(--gold)", color: "var(--gold-2)", background: "rgba(226,183,106,.14)" }
                  : undefined
              }
            >
              💬 CS · 정책의견 관리
            </button>
          </div>
          {tab === "cs" ? (
            <AdminCsDashboard token={token} />
          ) : (
            <>
          {loadMsg && (
            <div className="card">
              <p className="msg err" style={{ margin: 0 }}>
                {loadMsg}
              </p>
            </div>
          )}
          {data && data.ok && (
            <>
              <div className="card">
                <h2>유료 전환 의향</h2>
                <div className="grid">
                  <div className="stat">
                    <span>총 응답</span>
                    <b>{data.total ?? 0}</b>
                  </div>
                  <div className="stat">
                    <span>👍 찬성 · 유료 이용</span>
                    <b>
                      {data.willing_count ?? 0} <small>({data.willing_pct ?? 0}%)</small>
                    </b>
                    <div className="bar">
                      <i style={{ width: `${data.willing_pct ?? 0}%` }} />
                    </div>
                  </div>
                  <div className="stat">
                    <span>👎 반대 · 무료일 때만</span>
                    <b>
                      {data.unwilling_count ?? 0} <small>({data.unwilling_pct ?? 0}%)</small>
                    </b>
                    <div className="bar no">
                      <i style={{ width: `${data.unwilling_pct ?? 0}%` }} />
                    </div>
                  </div>
                </div>
              </div>

              <div className="card">
                <h2>💳 찬성 응답자 선호 요금제</h2>
                {(() => {
                  const yes = data.willing_count ?? 0;
                  const s = data.plans?.starter ?? 0;
                  const p = data.plans?.pro ?? 0;
                  const pct = (n: number) => (yes ? Math.round((n * 1000) / yes) / 10 : 0);
                  return (
                    <div className="grid">
                      <div className="stat">
                        <span>Starter · 월 ₩6,900 ($4.90) · 월 30곡</span>
                        <b>
                          {s} <small>({pct(s)}%)</small>
                        </b>
                        <div className="bar">
                          <i style={{ width: `${pct(s)}%` }} />
                        </div>
                      </div>
                      <div className="stat">
                        <span>Pro · 월 ₩12,900 ($9.90) · 월 80곡</span>
                        <b>
                          {p} <small>({pct(p)}%)</small>
                        </b>
                        <div className="bar">
                          <i style={{ width: `${pct(p)}%` }} />
                        </div>
                      </div>
                    </div>
                  );
                })()}
              </div>

              <div className="card">
                <h2>응답 이유</h2>
                {(["yes", "no"] as const).map((side) => (
                  <div key={side} style={{ marginBottom: 12 }}>
                    <div className="sub" style={{ margin: "0 0 6px" }}>
                      {side === "yes" ? "👍 찬성 이유" : "👎 반대 이유"}
                    </div>
                    {(side === "yes" ? YES_REASONS : NO_REASONS).map((code) => {
                      const n = data.reasons?.[code] ?? 0;
                      const denom = side === "yes" ? data.willing_count ?? 0 : data.unwilling_count ?? 0;
                      const pct = denom ? Math.round((n * 1000) / denom) / 10 : 0;
                      return (
                        <div key={code} style={{ marginBottom: 8 }}>
                          <div className="row">
                            <span>{REASON_LABEL[code] || code}</span>
                            <span className="spacer" />
                            <b>
                              {n}건 · {pct}%
                            </b>
                          </div>
                          <div className={`bar${side === "no" ? " no" : ""}`}>
                            <i style={{ width: `${Math.min(100, pct)}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              <div className="card">
                <h2>서비스 사용 현황</h2>
                <div className="grid">
                  <div className="stat">
                    <span>가입 회원(auth.users)</span>
                    <b>{data.users ?? 0}</b>
                  </div>
                  <div className="stat">
                    <span>총 실행 횟수</span>
                    <b>{data.runs ?? 0}</b>
                  </div>
                  <div className="stat">
                    <span>GPU 실행 / 기기 렌더</span>
                    <b>
                      {data.run_kinds?.gpu ?? 0} / {data.run_kinds?.local ?? 0}
                    </b>
                  </div>
                </div>
              </div>

              <div className="card">
                <h2>최근 응답 ({data.recent?.length ?? 0}건)</h2>
                {(data.recent?.length ?? 0) === 0 ? (
                  <p className="sub">아직 응답이 없습니다. 회원이 누적 2회 실행을 마친 뒤 3번째 실행 시도에서 한 번 응답합니다.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>시각 (KST)</th>
                        <th>의향</th>
                        <th>요금제</th>
                        <th>이유</th>
                        <th>한 줄 의견</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.recent?.map((r, i) => (
                        <tr key={`${r.at}-${i}`}>
                          <td>{fmt(r.at)}</td>
                          <td>
                            <span className={`tag ${r.willing ? "yes" : "no"}`}>{r.willing ? "👍 찬성" : "👎 반대"}</span>
                          </td>
                          <td>{r.plan_choice === "starter" ? "Starter" : r.plan_choice === "pro" ? "Pro" : "-"}</td>
                          <td>
                            {r.reasons.map((c) => (
                              <span key={c} className="tag">
                                {REASON_LABEL[c] || c}
                              </span>
                            ))}
                          </td>
                          <td>{r.comment || "-"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
            </>
          )}
        </>
      )}
    </main>
  );
}
