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
  try { snapshots.push(JSON.parse(await fs.readFile(path.join(SNAP, f), "utf8"))); }
  catch (e) { console.warn(`読めない記録を飛ばしました: ${f}`); }
}
await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify({ updated_at: new Date().toISOString(), snapshots }));
console.log(`記録の一覧: ${snapshots.length} 日分`);
