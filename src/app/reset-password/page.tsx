"use client";

import { useEffect, useState } from "react";

type Cfg = { url: string; anonKey: string };

/** Supabase 비밀번호 재설정 메일 링크 → 새 비밀번호 설정 화면 */
export default function ResetPasswordPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "done" | "invalid">("loading");
  const [reason, setReason] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/client-config")
      .then((r) => r.json())
      .then((c) => setCfg({ url: c.url, anonKey: c.anonKey }))
      .catch(() => undefined);

    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const query = new URLSearchParams(window.location.search);
    const errDesc = hash.get("error_description") || query.get("error_description");
    const access = hash.get("access_token");
    if (errDesc) {
      setReason(errDesc);
      setPhase("invalid");
      return;
    }
    if (access) {
      setToken(access);
      setPhase("ready");
      return;
    }
    const code = query.get("code");
    if (code) {
      // PKCE 코드가 넘어온 경우 — 클라이언트 verifier 가 없으면 열 수 없다.
      setReason("code_flow");
      setPhase("invalid");
      return;
    }
    setReason("no_token");
    setPhase("invalid");
  }, []);

  async function submit() {
    if (!cfg || !token) return;
    if (pw.length < 6) {
      setMsg("비밀번호는 6자 이상으로 입력해 주세요.");
      return;
    }
    if (pw !== pw2) {
      setMsg("비밀번호가 서로 다릅니다.");
      return;
    }
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch(`${cfg.url}/auth/v1/user`, {
        method: "PUT",
        headers: {
          apikey: cfg.anonKey,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ password: pw }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const text =
          data?.msg ||
          data?.error_description ||
          data?.message ||
          (data?.error_code === "same_password"
            ? "기존 비밀번호와 다른 비밀번호를 입력해 주세요."
            : "비밀번호를 변경하지 못했습니다. 재설정 링크가 만료되었을 수 있습니다.");
        setMsg(text);
        setBusy(false);
        return;
      }
      setPhase("done");
      setPw("");
      setPw2("");
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch {
        /* ignore */
      }
    } catch (e) {
      setMsg((e as Error).message || "네트워크 오류가 발생했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="wrap" style={{ maxWidth: 480 }}>
      <div className="card">
        <h1>AI MIX MASTERING</h1>
        <p className="sub">비밀번호 재설정 · Password reset</p>

        {phase === "loading" && <p>확인 중…</p>}

        {phase === "invalid" && (
          <div>
            <p className="msg err">
              {reason === "code_flow"
                ? "이 재설정 링크는 이 브라우저에서 열 수 없습니다. 비밀번호 찾기를 다시 요청해 주세요."
                : reason === "no_token"
                  ? "재설정 정보가 없는 주소입니다. 비밀번호 찾기를 다시 요청해 주세요."
                  : "재설정 링크가 만료되었거나 올바르지 않습니다. 비밀번호 찾기를 다시 요청해 주세요."}
            </p>
            <p style={{ marginTop: 14 }}>
              <a href="/">← AI MIX MASTERING 홈으로 돌아가기</a>
            </p>
          </div>
        )}

        {phase === "ready" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <p className="sub" style={{ marginBottom: 8 }}>
              새 비밀번호를 입력해 주세요.
            </p>
            <label htmlFor="rp-pw">새 비밀번호 (6자 이상)</label>
            <input
              id="rp-pw"
              type="password"
              autoComplete="new-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              placeholder="••••••••"
            />
            <label htmlFor="rp-pw2">새 비밀번호 확인</label>
            <input
              id="rp-pw2"
              type="password"
              autoComplete="new-password"
              value={pw2}
              onChange={(e) => setPw2(e.target.value)}
              placeholder="••••••••"
            />
            <div className="msg err" role="alert">
              {msg}
            </div>
            <button type="submit" className="primary" style={{ width: "100%", marginTop: 8 }} disabled={busy}>
              {busy ? "변경 중…" : "비밀번호 변경"}
            </button>
          </form>
        )}

        {phase === "done" && (
          <div>
            <p className="msg" role="status">
              비밀번호를 변경했습니다. 이제 새 비밀번호로 로그인할 수 있습니다.
            </p>
            <p style={{ marginTop: 14 }}>
              <a href="/">→ AI MIX MASTERING 로그인하러 가기</a>
            </p>
          </div>
        )}
      </div>
      <p className="sub" style={{ textAlign: "center" }}>
        AI MIX MASTERING · 이지코리아 주식회사
      </p>
    </main>
  );
}
