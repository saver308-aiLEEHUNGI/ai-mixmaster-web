"use client";

import { useCallback, useEffect, useState } from "react";

interface Ticket {
  id: string;
  app_name: string;
  user_id: string | null;
  user_email: string;
  category: string;
  title: string;
  content: string;
  status: string;
  admin_reply: string | null;
  replied_at: string | null;
  reported_to_owner: boolean;
  created_at: string;
}

interface CsResponse {
  ok?: boolean;
  isAdmin?: boolean;
  tickets?: Ticket[];
  counts?: Record<string, number>;
  code?: string;
  error?: string;
}

const CATEGORY_LABEL: Record<string, string> = {
  qa: "이용 문의(Q&A)",
  policy: "정책 의견 · 방향 제시",
  bug: "오류 · 결제 문의",
};
const CATEGORY_ICON: Record<string, string> = { qa: "❓", policy: "💡", bug: "🛠️" };
const STATUS_LABEL: Record<string, string> = { open: "미답변", answered: "답변완료", closed: "종료" };
const APP_LABEL: Record<string, string> = { "ai-mixmaster": "AI MIX MASTERING", "k-aimusic": "K-AI MUSIC" };

function fmt(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

function chipStyle(on: boolean): React.CSSProperties {
  return {
    padding: "6px 11px",
    borderRadius: 999,
    fontSize: ".76rem",
    fontWeight: 700,
    border: `1px solid ${on ? "var(--gold)" : "var(--line)"}`,
    background: on ? "rgba(226,183,106,.14)" : "var(--panel-2)",
    color: on ? "var(--gold-2)" : "var(--muted)",
  };
}

/** /admin — CS · 정책의견 관리 탭 (카테고리·상태 필터, 답변 입력·저장) */
export default function AdminCsDashboard({ token }: { token: string }) {
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState("all");
  const [app, setApp] = useState("all");
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState("");
  const [rowError, setRowError] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (status !== "all") qs.set("status", status);
      if (category !== "all") qs.set("category", category);
      if (app !== "all") qs.set("app_name", app);
      const q = qs.toString();
      const res = await fetch(`/api/cs${q ? `?${q}` : ""}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const j = (await res.json()) as CsResponse;
      if (!res.ok || !j.ok) {
        setError(j.error || "CS 접수 내역을 불러오지 못했습니다.");
        setTickets([]);
        return;
      }
      if (!j.isAdmin) {
        setError("관리자 계정(saver308@gmail.com)만 접근할 수 있습니다.");
        setTickets([]);
        return;
      }
      setTickets(j.tickets ?? []);
      setCounts(j.counts ?? null);
      const next: Record<string, string> = {};
      for (const t of j.tickets ?? []) next[t.id] = t.admin_reply ?? "";
      setDrafts(next);
    } catch (e) {
      setError((e as Error).message || "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [token, category, status, app]);

  useEffect(() => {
    void load();
  }, [load]);

  async function patch(t: Ticket, body: Record<string, unknown>, okMsg: string) {
    if (savingId) return;
    setRowError((prev) => ({ ...prev, [t.id]: "" }));
    setNotice("");
    setSavingId(t.id);
    try {
      const res = await fetch("/api/cs", {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ id: t.id, ...body }),
      });
      const j = (await res.json()) as { ok?: boolean; error?: string; code?: string };
      if (!res.ok || !j.ok) {
        setRowError((prev) => ({ ...prev, [t.id]: j.error || "저장하지 못했습니다." }));
        return;
      }
      setNotice(okMsg);
      await load();
    } catch (e) {
      setRowError((prev) => ({ ...prev, [t.id]: (e as Error).message || "네트워크 오류" }));
    } finally {
      setSavingId("");
    }
  }

  function saveReply(t: Ticket) {
    const reply = (drafts[t.id] ?? "").trim();
    if (!reply) {
      setRowError((prev) => ({ ...prev, [t.id]: "답변 내용을 입력해 주세요." }));
      return;
    }
    void patch(t, { admin_reply: reply, status: "answered" }, "답변을 저장했습니다.");
  }

  return (
    <div>
      <div className="card">
        <div className="row" style={{ marginBottom: 8 }}>
          <div>
            <h2 style={{ margin: 0 }}>💬 CS · 정책의견 관리</h2>
            <p className="sub" style={{ margin: "4px 0 0" }}>
              AI MIX MASTERING · K-AI MUSIC 공용 접수함 · 답변을 저장하면 상태가 &lsquo;답변완료&rsquo;로 바뀝니다
            </p>
          </div>
          <span className="spacer" />
          <button type="button" onClick={() => void load()} disabled={loading}>
            새로고침
          </button>
        </div>

        {counts ? (
          <div className="grid" style={{ marginBottom: 12 }}>
            <div className="stat">
              <span>전체</span>
              <b>{counts.total ?? 0}</b>
            </div>
            <div className="stat">
              <span>미답변</span>
              <b>{counts.open ?? 0}</b>
            </div>
            <div className="stat">
              <span>답변완료</span>
              <b>{counts.answered ?? 0}</b>
            </div>
            <div className="stat">
              <span>정책 의견</span>
              <b>{counts.policy ?? 0}</b>
            </div>
          </div>
        ) : null}

        <div className="row" style={{ marginBottom: 8 }}>
          <span className="sub" style={{ margin: 0, fontSize: ".74rem", fontWeight: 700 }}>
            카테고리
          </span>
          {[
            ["all", "전체"],
            ["policy", "💡 정책 의견·방향 제시"],
            ["qa", "❓ 이용 문의"],
            ["bug", "🛠️ 오류"],
          ].map(([code, label]) => (
            <button key={code} type="button" style={chipStyle(category === code)} onClick={() => setCategory(code)}>
              {label}
            </button>
          ))}
        </div>
        <div className="row" style={{ marginBottom: 8 }}>
          <span className="sub" style={{ margin: 0, fontSize: ".74rem", fontWeight: 700 }}>
            상태
          </span>
          {[
            ["all", "전체"],
            ["open", "미답변"],
            ["answered", "답변완료"],
            ["closed", "종료"],
          ].map(([code, label]) => (
            <button key={code} type="button" style={chipStyle(status === code)} onClick={() => setStatus(code)}>
              {label}
            </button>
          ))}
        </div>
        <div className="row">
          <span className="sub" style={{ margin: 0, fontSize: ".74rem", fontWeight: 700 }}>
            앱
          </span>
          {[
            ["all", "공용 전체"],
            ["ai-mixmaster", "AI MIX MASTERING"],
            ["k-aimusic", "K-AI MUSIC"],
          ].map(([code, label]) => (
            <button key={code} type="button" style={chipStyle(app === code)} onClick={() => setApp(code)}>
              {label}
            </button>
          ))}
        </div>
        {notice ? <div className="msg">{notice}</div> : null}
        {error ? <div className="msg err">{error}</div> : null}
      </div>

      {loading && tickets.length === 0 ? (
        <div className="card">불러오는 중…</div>
      ) : tickets.length === 0 ? (
        <div className="card">
          <p className="sub" style={{ margin: 0 }}>
            조건에 맞는 접수 내역이 없습니다.
          </p>
        </div>
      ) : (
        tickets.map((t) => {
          const saving = savingId === t.id;
          return (
            <div key={t.id} className="card">
              <div className="row" style={{ gap: 6 }}>
                <span className="tag">
                  {CATEGORY_ICON[t.category] ?? "💬"} {CATEGORY_LABEL[t.category] ?? t.category}
                </span>
                <span
                  className="tag"
                  style={
                    t.status === "answered"
                      ? { color: "var(--emerald)", borderColor: "#1e6e55" }
                      : t.status === "open"
                        ? { color: "var(--gold-2)", borderColor: "#6b5426" }
                        : undefined
                  }
                >
                  {STATUS_LABEL[t.status] ?? t.status}
                </span>
                <span className="tag">{APP_LABEL[t.app_name] ?? t.app_name}</span>
                {t.reported_to_owner ? <span className="tag">📢 대표 보고</span> : null}
                <span className="spacer" />
                <span className="sub" style={{ margin: 0, fontSize: ".76rem" }}>
                  {fmt(t.created_at)}
                </span>
              </div>
              <div className="sub" style={{ margin: "6px 0 0", fontSize: ".78rem" }}>
                {t.user_email} · <span className="mono">{t.id.slice(0, 8)}</span>
              </div>
              <b style={{ display: "block", marginTop: 8, fontSize: ".98rem" }}>{t.title}</b>
              <p style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", fontSize: ".86rem", lineHeight: 1.55 }}>
                {t.content}
              </p>

              {t.admin_reply && t.replied_at ? (
                <div
                  style={{
                    marginTop: 10,
                    padding: "10px 12px",
                    borderRadius: 12,
                    border: "1px solid #2b4a3d",
                    background: "rgba(62,224,164,.07)",
                  }}
                >
                  <div style={{ fontSize: ".74rem", fontWeight: 800, color: "var(--emerald)" }}>
                    💬 등록된 답변 · {fmt(t.replied_at)}
                  </div>
                  <p style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", fontSize: ".86rem", lineHeight: 1.55 }}>
                    {t.admin_reply}
                  </p>
                </div>
              ) : null}

              <label htmlFor={`reply-${t.id}`}>관리자 답변</label>
              <textarea
                id={`reply-${t.id}`}
                value={drafts[t.id] ?? ""}
                onChange={(e) => setDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))}
                maxLength={5000}
                rows={4}
                disabled={saving}
                placeholder="답변을 입력하세요. 저장하면 회원의 '내 문의 내역'에 바로 표시됩니다."
                style={{
                  width: "100%",
                  padding: "11px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--line)",
                  background: "var(--panel-2)",
                  color: "var(--text)",
                  font: "inherit",
                  resize: "vertical",
                }}
              />
              {rowError[t.id] ? <div className="msg err">{rowError[t.id]}</div> : null}
              <div className="row" style={{ marginTop: 8, justifyContent: "flex-end" }}>
                <button
                  type="button"
                  onClick={() =>
                    void patch(
                      t,
                      { reported_to_owner: !t.reported_to_owner },
                      t.reported_to_owner ? "대표 보고 표시를 해제했습니다." : "대표 보고로 표시했습니다.",
                    )
                  }
                  disabled={saving}
                >
                  {t.reported_to_owner ? "대표 보고 해제" : "📢 대표 보고"}
                </button>
                {t.status !== "open" ? (
                  <button type="button" onClick={() => void patch(t, { status: "open" }, "미답변으로 되돌렸습니다.")} disabled={saving}>
                    미답변으로
                  </button>
                ) : null}
                {t.status !== "closed" ? (
                  <button type="button" onClick={() => void patch(t, { status: "closed" }, "티켓을 종료했습니다.")} disabled={saving}>
                    종료
                  </button>
                ) : null}
                <button type="button" className="primary" onClick={() => saveReply(t)} disabled={saving}>
                  {saving ? "저장 중…" : t.admin_reply ? "답변 수정 저장" : "답변 저장"}
                </button>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
