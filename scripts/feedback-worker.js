// 3476 王国ポータル ご意見・要望の受け取り役（Cloudflare Workers）
// サイトのフォームから届いた声を、GitHub の非公開リポジトリ state3476/feedback の Issue にする。
// 必要な設定（Cloudflare の Worker の「設定」→「変数とシークレット」）:
//   GH_TOKEN … シークレット。GitHub の Fine-grained token（state3476/feedback の Issues: Read and write だけ）
// IP アドレスや端末の情報は、Issue に書かない（保存しない）。

const REPO = "state3476/feedback";
const ORIGINS = ["https://state3476.github.io"];
const KINDS = ["ツールの要望", "ツールの感想・不具合", "テストの感想・要望", "サイト全体のお問い合わせ"];
const MAX_BODY = 2000, MAX_NAME = 40, MAX_PAGE = 100;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const res = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return res(405, { ok: false, error: "method" });
    if (!ORIGINS.includes(origin)) return res(403, { ok: false, error: "origin" });

    let d;
    try { d = await req.json(); } catch { return res(400, { ok: false, error: "json" }); }
    // いたずら対策：見えない欄（hp）に何か入っている、開いてから3秒未満で送られたものは、受け取ったふりをして捨てる
    if (d.hp || !(Number(d.ms) >= 3000)) return res(200, { ok: true });

    const kind = KINDS.includes(d.kind) ? d.kind : "サイト全体のお問い合わせ";
    const body = String(d.body || "").trim().slice(0, MAX_BODY);
    const name = String(d.name || "").trim().slice(0, MAX_NAME);
    const page = String(d.page || "").trim().slice(0, MAX_PAGE);
    if (body.length < 2) return res(400, { ok: false, error: "empty" });

    // 同じ人の連投を少しだけ防ぐ（同じ IP から1分に3件まで。IP そのものは保存しない）
    const ip = req.headers.get("CF-Connecting-IP") || "";
    const key = new Request("https://rate.local/" + await sha(ip + new Date().toISOString().slice(0, 16)));
    const cache = caches.default, hit = await cache.match(key);
    const n = hit ? Number(await hit.text()) : 0;
    if (n >= 3) return res(429, { ok: false, error: "rate" });
    await cache.put(key, new Response(String(n + 1), { headers: { "Cache-Control": "max-age=60" } }));

    const title = `[${kind}] ${body.replace(/\s+/g, " ").slice(0, 40).replace(/@/g, "@\u200b")}`;
    const md = [
      `**種類**: ${kind}`,
      `**名前**: ${name ? esc(name) : "（なし）"}`,
      page ? `**ページ**: ${esc(page)}` : null,
      "",
      "---",
      "",
      esc(body),
    ].filter(x => x !== null).join("\n");
    const r = await fetch(`https://api.github.com/repos/${REPO}/issues`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.GH_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "state3476-feedback",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title, body: md }),
    });
    if (!r.ok) return res(502, { ok: false, error: "github", status: r.status });
    return res(200, { ok: true });
  },
};

// Markdown の記号やメンション（@名前）で Issue が崩れたり、だれかに通知が飛んだりしないようにする
function esc(s) { return s.replace(/[\\`*_{}\[\]<>#|~]/g, m => "\\" + m).replace(/@/g, "@\u200b"); }
async function sha(s) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join(""); }
