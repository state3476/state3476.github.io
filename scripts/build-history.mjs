// history/snapshots/ の毎日の記録から、直近の分を public/data/history.json にまとめる（API は使わない）。
// fetch.mjs の最後と、日程などを編集して公開するときに実行される。

import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SNAP = path.join(ROOT, "history", "snapshots");
const OUT = path.join(ROOT, "public", "data", "history.json");
const config = JSON.parse(await fs.readFile(path.join(ROOT, "config.json"), "utf8"));

const files = (await fs.readdir(SNAP).catch(() => [])).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
const keep = files.slice(-(config.history_days_on_site ?? 60));
const snapshots = [];
for (const f of keep) {
  try { const { territory, ...s } = JSON.parse(await fs.readFile(path.join(SNAP, f), "utf8")); snapshots.push(s); } // territory（全同盟の本部・旗）は大きいので載せない
  catch (e) { console.warn(`読めない記録を飛ばしました: ${f}`); }
}
await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify({ updated_at: new Date().toISOString(), snapshots }));
console.log(`記録の一覧: ${snapshots.length} 日分`);

// 移民のページ用（public/data/migration.json）：王国の人数の推移と、名簿の出入り
{
  let db = null;
  try { db = JSON.parse(await fs.readFile(path.join(ROOT, "history", "people.json"), "utf8")); } catch {}
  // 人数の推移は、月ごとにも見られるように記録をすべて使う（2026-12-24）
  const daily = [];
  for (const f of files) {
    try { const s = JSON.parse(await fs.readFile(path.join(SNAP, f), "utf8")); daily.push({ date: s.date, players: s.state?.player_count ?? null, alliances: s.state?.alliance_count ?? null, power: s.state?.power ?? null }); }
    catch {}
  }
  const P = db ? Object.entries(db.people).map(([uid, p]) => ({ uid: Number(uid), ...p })) : [];
  const byPow = (a, b) => (b.p || 0) - (a.p || 0);
  const newcomers = db ? P.filter((p) => p.first > db.baseline && !p.pre).sort((a, b) => b.first.localeCompare(a.first) || byPow(a, b)).slice(0, 2000) : [];
  const leavers = db?.last_full ? P.filter((p) => p.last < db.last_full).sort((a, b) => b.last.localeCompare(a.last) || byPow(a, b)).slice(0, 2000) : [];
  const moves = P.filter((p) => p.mv?.length).flatMap((p) => p.mv.map(([d, from, to]) => ({ uid: p.uid, n: p.n, d, from, to, p: p.p, f: p.f })))
    .sort((a, b) => b.d.localeCompare(a.d) || byPow(a, b)).slice(0, 300);
  const out = { updated_at: new Date().toISOString(), baseline: db?.baseline ?? null, last_full: db?.last_full ?? null, scope: db?.scope ?? 12, roster_people: P.length, daily, newcomers, leavers, moves };
  await fs.writeFile(path.join(ROOT, "public", "data", "migration.json"), JSON.stringify(out));
  console.log(`移民: 記録 ${P.length}人・新しく ${newcomers.length}人・消えた ${leavers.length}人・移動 ${moves.length}件`);
}
