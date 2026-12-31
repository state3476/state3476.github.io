// Whiteout Stats API から 1 つの王国（config.json の kid）のデータを取り、public/data/ に保存する。
// GitHub Actions から毎日 1 回実行する想定。1 回の実行で使う API 回数は「1 + 名簿を取る同盟の数」（初期設定で 13 回）。
// 必要な環境変数: WOS_API_KEY（GitHub の Secrets に保存）
//
// 保存するもの
//   public/data/state.json          王国の概要とランキング（サイトで使う項目だけ）
//   public/data/alliances/<タグ>.json 上位同盟の名簿
//   history/snapshots/<日付>.json    毎日の記録（小さくまとめたもの。リポジトリに残して推移の比較に使う）
//   public/data/history.json        直近の記録をまとめたもの（サイトで前回比を出すのに使う）
//   public/data/svs.json            SvS の対戦相手・準備のスコア・過去の結果（Frosty のキーならランキングも）
//
//   public/data/calendar.json       ゲーム内のイベントカレンダー（Frosty のキーのときだけ）
//
// SvS の期間中（content/events.json の kind が svs の予定の日〜最後の翌日）は、全部の取得から5時間たっていなければ
// SvS の点だけを取る（1回2〜20回ほど、20秒くらい）。cron-job.org から1時間ごとに起動しても軽く済むようにするため。
// 環境変数 WOS_MODE=svs なら、いつでも SvS だけ。WOS_MODE=all なら、いつでも全部。

import fs from "node:fs/promises";
import path from "node:path";

const API_BASE = process.env.WOS_API_BASE || "https://api.whiteoutstats.com/v1";
const API_KEY = process.env.WOS_API_KEY;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA = path.join(ROOT, "public", "data");
const SNAP = path.join(ROOT, "history", "snapshots");
const MIN_INTERVAL_MS = Number(process.env.WOS_MIN_INTERVAL_MS ?? 1050); // 毎分 60 回の制限に合わせる

if (!API_KEY) {
  console.error("WOS_API_KEY が設定されていません。GitHub の Settings > Secrets and variables > Actions に登録してください。");
  process.exit(1);
}

const config = JSON.parse(await fs.readFile(path.join(ROOT, "config.json"), "utf8"));
const KID = Number(config.kid);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = new Date().toISOString();
// 記録の日付は日本時間で付ける
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

// ---------- API 呼び出し（回数管理つき） ----------
let budget = 0;
let lastCallAt = 0;
class BudgetExhausted extends Error {}

async function api(pathAndQuery, { counted = true } = {}) {
  if (counted && budget <= 0) throw new BudgetExhausted("本日の回数枠の上限に達しました");
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = lastCallAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    const res = await fetch(API_BASE + pathAndQuery, {
      headers: { Authorization: `Bearer ${API_KEY}`, Accept: "application/json" },
      signal: AbortSignal.timeout(150000),
    });
    if (counted) budget--;
    if (res.status === 429) {
      const dayLeft = Number(res.headers.get("X-RateLimit-Remaining-Day"));
      if (dayLeft === 0) throw new BudgetExhausted("API 側で 1 日の上限に達しました");
      const reset = Number(res.headers.get("X-RateLimit-Reset-Minute"));
      const ms = reset ? Math.max(1000, reset * 1000 - Date.now() + 500) : 61000;
      console.warn(`429: ${Math.round(ms / 1000)} 秒待って再試行 (${pathAndQuery})`);
      await sleep(ms);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status >= 500 && attempt < 4) { await sleep(5000); continue; }
      throw new Error(`HTTP ${res.status} ${pathAndQuery} ${text.slice(0, 200)}`);
    }
    return res.json();
  }
  throw new Error(`再試行の上限に達しました: ${pathAndQuery}`);
}

// ---------- 応答の形の違いを吸収するヘルパー ----------
function firstArray(obj, keys) {
  if (Array.isArray(obj)) return obj;
  if (!obj || typeof obj !== "object") return [];
  for (const k of keys) if (Array.isArray(obj[k])) return obj[k];
  for (const v of Object.values(obj)) if (Array.isArray(v) && v.length && typeof v[0] === "object") return v;
  return [];
}
const pick = (o, fields) => Object.fromEntries(fields.filter((f) => o?.[f] !== undefined).map((f) => [f, o[f]]));

const STATE_FIELDS = [
  "kid", "name", "player_count", "alliance_count", "age_days", "opened_on", "power", "avg_power", "power_rank",
  "power_gain_7d", "labyrinth", "pet_power", "island_prosperity", "master_power", "active_7d", "active_30d",
  // SvS の相手との比較に使う（2026-12-22 追加）
  "active_14d", "gov_power", "kills", "troop_power", "hero_total", "chief_gear_power", "chief_charm_power",
  "research_power", "building_power", "migrant_score",
];
const KEEP_BOARDS = new Set([
  "alliance_power", "personal_power",
  "labyrinth", "land_of_heroes", "cave_of_monsters", "charm_mine", "research_center", "gear_forge", "gaia_heart",
  "chief_gear", "chief_charm", "master_power", "pet_power",
]);
const ALLIANCE_ROW = ["rank", "abbr", "name", "score", "member_count", "leader_name"];
const PLAYER_ROW = ["rank", "uid", "nick_name", "alliance_abbr", "score", "score_label"];
// ゲーム内のプレイヤーアイコン（URL）。上位3人だけ保存する。項目名が分からないので候補を順に探す
// （2026-12-15 追加。ゲーム画像の使用は公式サポートの了承あり）
const AVATAR_KEYS = ["avatar_image", "avatar", "avatar_url", "avatar_img", "head_img", "headimg", "profile_image", "icon_url"];
function findAvatar(o) {
  if (!o || typeof o !== "object") return null;
  for (const k of AVATAR_KEYS) if (typeof o[k] === "string" && /^https?:\/\//.test(o[k])) return o[k];
  for (const [k, v] of Object.entries(o)) if (/avatar|head_?img/i.test(k) && typeof v === "string" && /^https?:\/\//.test(v)) return v;
  for (const v of Object.values(o)) if (v && typeof v === "object" && !Array.isArray(v)) { const a = findAvatar(v); if (a) return a; }
  return null;
}
const MEMBER_FIELDS = ["uid", "nick_name", "alliance_rank", "alliance_rank_label", "power", "furnace_level", "kills"];

function trimBoards(boards) {
  if (!boards) return [];
  const list = Array.isArray(boards) ? boards : Object.entries(boards).map(([key, v]) => ({ key, ...(Array.isArray(v) ? { rows: v } : v) }));
  return list
    .filter((b) => KEEP_BOARDS.has(b.key))
    .map((b) => ({
      key: b.key,
      rows: firstArray(b, ["rows", "entries", "items", "ranks"]).map((r, i) => {
        const row = pick(r, b.key === "alliance_power" ? ALLIANCE_ROW : PLAYER_ROW);
        if (b.key !== "alliance_power" && i < 3) { const av = findAvatar(r); if (av) row.avatar = av; }
        return row;
      }),
    }))
    .filter((b) => b.rows.length);
}
const rowsOf = (boards, key) => boards.find((b) => b.key === key)?.rows ?? [];

async function writeJSON(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data));
}
const safeTag = (tag) => encodeURIComponent(tag).replace(/%/g, "_");

// ---------- 名簿に載った人の記録（history/people.json。リポジトリに残す） ----------
// uid ごとに、名前・同盟・戦力・炉Lv・初めて載った日（first）・最後に載った日（last）・同盟の移動（mv）を持つ。
// 記録を始めた日（baseline）より後に初めて載った人を「新しく来た人」とみなす。
const PEOPLE = path.join(ROOT, "history", "people.json");
// 2026-12-24: 名簿を取る同盟を増やした日は、増えた分の人を「前からいた人」（pre）にする（新しく来た人に数えない）。
// 名簿から消えた人は、いまの王国をプレイヤー情報で確かめる（1人1回、1回の実行で40人まで）。
//   out＝ほかの王国へ移った（王国の番号）、stay＝3476 にいる（いまの同盟。無所属は "-"）、gone＝見つからない、pn＝いまの戦力、chk＝確かめた日
async function updatePeople(members, complete, scope = 12) {
  let db = null;
  try { db = JSON.parse(await fs.readFile(PEOPLE, "utf8")); } catch {}
  if (!db) db = { baseline: today, last_full: null, scope, people: {} };
  const widened = scope > (db.scope ?? 12);
  let added = 0, moved = 0;
  for (const m of members) {
    if (m.uid == null) continue;
    const k = String(m.uid), p = db.people[k];
    if (!p) {
      db.people[k] = { n: m.nick_name ?? "", a: m.abbr, p: m.power ?? null, f: m.furnace_level ?? null, fp: m.power ?? null, first: today, last: today };
      if (widened) db.people[k].pre = 1;
      else if (today !== db.baseline) added++;
    } else {
      if (p.a !== m.abbr) { (p.mv ||= []).push([today, p.a, m.abbr]); if (p.mv.length > 5) p.mv.shift(); moved++; }
      Object.assign(p, { n: m.nick_name ?? p.n, a: m.abbr, p: m.power ?? p.p, f: m.furnace_level ?? p.f, last: today });
      for (const x of ["out", "stay", "gone", "chk", "pn"]) delete p[x];
    }
  }
  if (complete) { db.last_full = today; db.scope = scope; }
  await writeJSON(PEOPLE, db);
  log.push(`名簿の記録: ${Object.keys(db.people).length}人（新しく ${added}人、同盟の移動 ${moved}件${widened ? `、名簿の範囲を ${scope} 同盟に広げた` : ""}）`);
  if (!complete) return;
  // 名簿から消えた人の行き先（3476 にいた人は7日ごとに確かめ直す）
  const days = (d) => (Date.parse(today) - Date.parse(d)) / 864e5;
  const todo = Object.entries(db.people)
    .filter(([, p]) => p.last < db.last_full && !p.out && !p.gone && (!p.chk || (p.stay && days(p.chk) >= 7)))
    .sort((a, b) => b[1].last.localeCompare(a[1].last)).slice(0, 40);
  let out = 0, stay = 0;
  try {
    for (const [uid, p] of todo) {
      const r = await api(`/players/${encodeURIComponent(uid)}?id_type=uid&include=base`);
      const pl = r?.player ?? null;
      p.chk = today;
      if (!pl) { p.gone = 1; continue; }
      if (pl.power != null) p.pn = pl.power;
      const kid = Number(pl.kid);
      if (kid && kid !== KID) { p.out = kid; delete p.stay; out++; } else { p.stay = pl.alliance?.abbr || "-"; stay++; }
    }
  } finally {
    await writeJSON(PEOPLE, db);
    if (todo.length) log.push(`名簿から消えた人の確認: ${todo.length}人（ほかの王国 ${out}人・3476 にいる ${stay}人）`);
  }
}

// ---------- SvS ----------
// 無料キーで取れるもの: /states/{kid}/svs/history（対戦相手・準備の点・日ごとの点・勝ち負け。10分ごとに更新）
// Frosty だけのもの: /svs（対戦カード）・/svs/scores（5分ごとの点）・/svs/ranks（個人・同盟のランキング）
// Frosty かどうかは /usage の frosty で分かるので、加入したら自動で切り替わる。
const SVS_ROW = ["season", "date", "ts", "opponent", "prep", "castle", "result", "pending", "prep_score", "opponent_prep_score"];
const SVS_DAY = ["day", "name", "status", "state_score", "opponent_score", "begin_ts", "end_ts"];
const SVS_PLAYER = ["rank", "pair_rank", "nick_name", "alliance_abbr", "score"];
const SVS_ALLIANCE = ["rank", "pair_rank", "abbr", "name", "score"];
const svsDays = (list) => (Array.isArray(list) ? list : []).map((d) => pick(d, SVS_DAY));

async function updateSvs(frosty) {
  const file = path.join(DATA, "svs.json");
  let out = {};
  try { out = JSON.parse(await fs.readFile(file, "utf8")) || {}; } catch {}
  let ok = 0;
  // 1つ失敗しても、ほかのデータと前回の値は残す
  const part = async (name, fn) => {
    try { await fn(); ok++; }
    catch (e) { if (e instanceof BudgetExhausted) throw e; console.error(e); log.push(`SvS ${name}: 取得に失敗（${e.message.slice(0, 120)}）`); }
  };

  await part("履歴", async () => {
    const h = await api(`/states/${KID}/svs/history`);
    const rows = firstArray(h, ["history", "seasons", "svs", "items", "rows", "results"]).filter((r) => r && (r.ts || r.date));
    if (!rows.length) { if (h) console.log("SvS 履歴の項目:", Object.keys(h).join(",")); return; }
    out.history = rows.slice(0, 20).map((r) => ({
      ...pick(r, SVS_ROW),
      opponent: r.opponent?.kid ?? r.opponent ?? null,
      days: svsDays(r.prep_days),
      king: r.king ? { name: r.king.name ?? null, alliance: r.king.alliance ?? null } : null,
    }));
    out.totals = pick(h, ["prep_won", "prep_lost", "castle_won", "castle_lost", "castle_held"]);
    log.push(`SvS 履歴: ${rows.length} 件`);
  });

  out.frosty = !!frosty;
  // 終わった回の番号。次の組み合わせが出るまで、API は前回の対戦カードとスコアを返し続けるので、今回と取り違えないために使う
  const doneSeasons = new Set((out.history || []).filter((r) => !r.pending && r.season != null).map((r) => Number(r.season)));
  const kidOf = (v) => Number(v?.kid ?? v) || null; // opponent は {kid} のことも数字のこともある
  if (!frosty) { delete out.matchup; delete out.live; delete out.ranks; }
  else {
    await part("対戦カード", async () => {
      const m = await api(`/states/${KID}/svs`);
      const old = m && doneSeasons.has(Number(m.season));
      out.matchup = m ? { season: m.season ?? null, stage: m.stage ?? null, bye: !!m.bye, opponent: old ? null : kidOf(m.opponent) } : null;
      log.push(`SvS 対戦カード: シーズン${m?.season ?? "?"}・相手 ${kidOf(m?.opponent) ?? "なし"}${old ? "（前回のもの。今回の組み合わせはまだ）" : ""}`);
    });
    await part("スコア", async () => {
      const s = await api(`/states/${KID}/svs/scores`); // まだ点がないときは 404（null）
      out.live = s ? { ...pick(s, ["season", "stage", "score", "opponent_score"]), opponent: kidOf(s.opponent), days: svsDays(s.days), at: now } : null;
    });
    await part("ランキング", async () => {
      const ranks = { players: {}, alliances: {} };
      const started = (out.live?.days ?? []).filter((d) => d.begin_ts && d.begin_ts * 1000 <= Date.now()).map((d) => `day_${d.day}`);
      if (out.live) for (const type of ["players", "alliances"]) for (const phase of ["overall", ...started]) {
        const r = await api(`/states/${KID}/svs/ranks?type=${type}&phase=${phase}&scope=state&limit=${type === "players" ? 100 : 30}`);
        const rows = firstArray(r, ["ranks", "rows", type, "entries", "items"]).filter((x) => x && x.score != null && x.rank != null);
        if (rows.length) ranks[type][phase] = rows.map((x) => pick(x, type === "players" ? SVS_PLAYER : SVS_ALLIANCE));
      }
      out.ranks = Object.keys(ranks.players).length || Object.keys(ranks.alliances).length ? { ...ranks, season: out.live?.season ?? null, at: now } : null;
    });
    log.push(`SvS（Frosty）: スコア${out.live ? "あり" : "なし"}・ランキング${out.ranks ? "あり" : "なし"}`);
  }

  // 相手の王国（比較用、2026-12-22 追加。無料キーで取れる）。
  // 相手は Frosty の対戦カード → 今回の記録（準備が始まると出る）→ content/svs.json の手入力 の順で決める。
  // 1回2回（王国の概要とランキング・SvS の記録）。同じ相手を3時間以内に取っていれば取らない。
  await part("相手の王国", async () => {
    let manual = null;
    try { manual = JSON.parse(await fs.readFile(path.join(ROOT, "public", "content", "svs.json"), "utf8")); } catch {}
    const pend = (out.history || []).find((r) => r.pending && r.opponent);
    const from = out.matchup?.opponent ? "matchup" : pend ? "history" : manual?.opponent ? "manual" : null;
    const opp = Number(out.matchup?.opponent || pend?.opponent || manual?.opponent) || null;
    if (!opp || opp === KID) { delete out.opp; return; }
    if (out.opp?.kid === opp && Date.now() - Date.parse(out.opp.at || 0) < 3 * 3600e3) { out.opp.from = from; return; }
    const body = await api(`/states/${opp}?include=boards&limit=50`);
    if (!body) throw new Error(`王国 ${opp} が見つかりません`);
    const bd = trimBoards(body.boards ?? body.state?.boards);
    const h = await api(`/states/${opp}/svs/history`);
    const rows = firstArray(h, ["svs", "history", "seasons", "items", "rows", "results"]).filter((r) => r && (r.ts || r.date));
    out.opp = {
      kid: opp, from, at: now,
      state: pick(body.state ?? body, STATE_FIELDS),
      alliances: rowsOf(bd, "alliance_power").slice(0, 10),
      power: rowsOf(bd, "personal_power").slice(0, 50).map((r) => r.score ?? null),
      power_uid: rowsOf(bd, "personal_power").slice(0, 50).map((r) => r.uid ?? null), // 乗り手の比較で箱主を除くため（2026-12-27）
      labyrinth: rowsOf(bd, "labyrinth").slice(0, 50).map((r) => r.score ?? null),
      history: rows.slice(0, 10).map((r) => ({ ...pick(r, SVS_ROW), opponent: r.opponent?.kid ?? r.opponent ?? null, days: svsDays(r.prep_days) })),
      totals: pick(h, ["prep_won", "prep_lost", "castle_won", "castle_lost", "castle_held"]),
    };
    log.push(`SvS 相手 #${opp}（${from}）: 記録 ${rows.length} 件`);
  });

  // 相手と 3476 の上位15人（箱主になる人）の比較用（2026-12-27 追加）。
  // 地底探検の上位15人をそれぞれ取る。相手の15人はくわしい情報（英雄・兵士・領主装備・戦力の内訳）も取り、
  // data/players/<uid>.json に保存する（個人のページでそのまま見られる）。1日1回、相手が変わったときも取り直す。1回 約32回（1人2回）。
  await part("相手の上位15人", async () => {
    const opp = out.opp?.kid;
    if (!opp) return;
    if (out.opp.top?.kid === opp && Date.now() - Date.parse(out.opp.top.at || 0) < 20 * 3600e3) return;
    if (budget < 80) { log.push("SvS 相手の上位15人: 回数が足りないので飛ばす"); return; }
    const body = await api(`/states/${opp}?include=boards&limit=15`);
    const bd = trimBoards(body?.boards ?? body?.state?.boards);
    const lab = rowsOf(bd, "labyrinth").slice(0, 15), pw = rowsOf(bd, "personal_power");
    const ids = lab.map((r) => r.uid).filter(Boolean);
    const det = new Map();
    if (ids.length) {
      const r = await api(`/players?ids=${ids.join(",")}&id_type=uid&include=base,heroes,ranks,chief_gear,troops&max_age=3600`);
      budget -= ids.length - 1; lastCallAt = Date.now() + (ids.length - 1) * 1000; // 1人1回
      const st = await api(`/players/stats?ids=${ids.join(",")}&id_type=uid&max_age=3600`);
      budget -= ids.length - 1; lastCallAt = Date.now() + (ids.length - 1) * 1000;
      const stats = new Map(firstArray(st, ["players", "items"]).map((x) => [String(x.uid), x.stats ?? null]));
      for (const o of firstArray(r, ["players", "items"])) {
        const uid = String(o.uid ?? o.player?.uid ?? ""); if (!uid) continue;
        const sp = slimPlayer(o);
        det.set(uid, sp);
        const file = path.join(PLAYERS, `${uid}.json`);
        let old = null; try { old = JSON.parse(await fs.readFile(file, "utf8")); } catch {}
        const hist = (old?.hist || []).filter((h) => h[0] !== today);
        hist.push([today, sp.base.power ?? null, sp.ranks?.labyrinth ?? null, sp.base.furnace_level ?? null]);
        await writeJSON(file, { updated_at: now, ...sp, stats: stats.get(uid) ?? old?.stats ?? null, hist: hist.slice(-90), first: old?.first ?? null, mv: old?.mv ?? [] });
      }
    }
    out.opp.top = { kid: opp, at: now, rows: lab.map((x, i) => {
      const sp = det.get(String(x.uid));
      return { rank: x.rank ?? i + 1, uid: x.uid ?? null, name: x.nick_name ?? "", abbr: x.alliance_abbr ?? "", lab: x.score ?? null,
        power: sp?.base?.power ?? pw.find((y) => y.uid === x.uid)?.score ?? null, furnace: sp?.base?.furnace_level ?? null, detail: !!sp };
    }) };
    log.push(`SvS 相手の上位15人: ${lab.length}人（くわしい情報 ${det.size}人）`);
  });
  if (ok) { out.updated_at = now; await writeJSON(file, out); }
}

// ---------- ゲーム内のイベントカレンダー（Frosty だけ。API 側は 9:00（日本時間）に1日1回の更新） ----------
async function updateCalendar() {
  const r = await api(`/states/${KID}/events`);
  const events = (r?.categories || []).flatMap((c) => (c.events || []).map((e) => ({ cat: c.name ?? e.category ?? "", name: e.name ?? "", begin: e.begin_ts ?? null, end: e.end_ts ?? null })))
    .filter((e) => e.name && e.begin && e.end);
  if (!events.length) { log.push("イベントカレンダー: 予定なし（前回の値を残す）"); return; }
  await writeJSON(path.join(DATA, "calendar.json"), { updated_at: now, date: r.date ?? null, events });
  log.push(`イベントカレンダー: ${events.length} 件`);
}

// ---------- 今回は SvS だけにするか ----------
async function svsOnly() {
  if (process.env.WOS_MODE === "svs") return true;
  if (process.env.WOS_MODE === "all") return false;
  try {
    const ev = JSON.parse(await fs.readFile(path.join(ROOT, "public", "content", "events.json"), "utf8"));
    const addDay = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
    const during = (ev.events || []).some((e) => e.kind === "svs" && e.start && e.start <= today && today <= addDay(e.end || e.start, 1));
    if (!during) return false;
    const last = JSON.parse(await fs.readFile(path.join(DATA, "state.json"), "utf8")).updated_at;
    return Date.now() - Date.parse(last) < 5 * 3600e3;
  } catch { return false; }
}

// ---------- 個人の詳細（2026-12-24 追加） ----------
// public/data/players/<uid>.json に1人ずつ、public/data/players/index.json に一覧。
// 名簿（上位30同盟）の戦力の上位 players_daily 人（既定600）を、前回から6時間以上たっていれば取る（2026-12-28 までは1日1回）。
// /players?ids=（50人まで、1人1回）と /players/stats?ids=（同じ）。1分60回の制限に合わせて、50人ごとに約52秒あける。
// 領主装備を非公開にしている人は hidden のまま（中身は保存しない）。
const PLAYERS = path.join(DATA, "players");
const HERO_GEAR = ["slot", "name", "enhancement_level", "refine_level", "quality_label", "red"];
function slimPlayer(o) {
  const sec = (k) => o?.[k] ?? o?.player?.[k] ?? null;
  const pl = o?.player ?? {};
  const heroes = firstArray(sec("heroes"), ["heroes", "team", "items"]).map((h) => ({
    ...pick(h, ["name", "level", "star", "stars", "star_label", "quality", "power", "position", "exclusive_gear_level"]),
    skills: (h.skill_levels || []).map((x) => x.level),
    ex: h.exclusive_gear ? pick(h.exclusive_gear, ["name", "level"]) : null,
    gear: (h.gear || []).map((g) => pick(g, HERO_GEAR)),
  }));
  const cg = sec("chief_gear");
  const ranks = sec("ranks");
  const troops = firstArray(sec("troops") ?? sec("troop_levels"), ["troops", "items"]).map((t) => pick(t, ["type", "tier", "fire_crystal_level"]));
  return {
    base: { ...pick(pl, ["uid", "chief_id", "nick_name", "kid", "power", "furnace_level", "kills", "office", "x", "y"]), avatar: pl.avatar_url ?? findAvatar(pl),
      alliance: pl.alliance ? pick(pl.alliance, ["abbr", "name", "rank", "rank_label"]) : null },
    ranks: ranks ? { ...pick(ranks, ["power_rank", "kills_rank", "furnace_rank", "migrant_rank", "labyrinth", "labyrinth_rank"]),
      boards: (ranks.leaderboards || []).map((b) => pick(b, ["name", "value", "state_rank"])) } : null,
    heroes, troops,
    chief_gear: cg ? (cg.hidden ? { hidden: true } : { items: (cg.items || []).map((x) => ({ ...pick(x, ["slot", "name", "quality", "tier", "star", "strength_level"]), gems: (x.gems || []).length })) }) : null,
    cached_at: o?.cached_at ?? null,
  };
}
async function updatePlayers(members) {
  const limitN = config.players_daily ?? 600;
  let idx = null;
  try { idx = JSON.parse(await fs.readFile(path.join(PLAYERS, "index.json"), "utf8")); } catch {}
  // 2026-12-28: 1日1回 → 前回から6時間たっていれば取る（地底探検などの反映が1日遅れていたため）。
  // max_age も 86400（1日前のデータでよい）→ 3600 にして、Whiteout Stats に新しいデータを取りに行かせる（API の説明：既定 3600。全体の更新は最短2時間ごと）。
  if (idx?.updated_at && Date.now() - Date.parse(idx.updated_at) < (config.players_every_hours ?? 6) * 3600e3) { log.push("個人の詳細: 前回から6時間たっていないので飛ばす"); return; }
  if (budget < limitN * 2 + 200) { log.push(`個人の詳細: 回数が足りないので飛ばす（残り ${budget}）`); return; }
  let db = null;
  try { db = JSON.parse(await fs.readFile(PEOPLE, "utf8")); } catch {}
  const seen = new Set(), list = [];
  for (const m of [...members].sort((a, b) => (b.power || 0) - (a.power || 0))) {
    if (m.uid == null || seen.has(m.uid)) continue;
    seen.add(m.uid); list.push(m);
    if (list.length >= limitN) break;
  }
  const rows = [];
  let shown = false;
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50), ids = part.map((m) => m.uid).join(",");
    const r = await api(`/players?ids=${ids}&id_type=uid&include=base,heroes,ranks,chief_gear,troops&max_age=3600`);
    budget -= part.length - 1; lastCallAt = Date.now() + (part.length - 1) * 1000; // 1人1回なので、人数ぶん待つ
    const s = await api(`/players/stats?ids=${ids}&id_type=uid&max_age=3600`);
    budget -= part.length - 1; lastCallAt = Date.now() + (part.length - 1) * 1000;
    const got = firstArray(r, ["players", "items"]), st = new Map(firstArray(s, ["players", "items"]).map((x) => [String(x.uid), x.stats ?? null]));
    if (!shown && got[0]) { console.log("個人の詳細の項目:", Object.keys(got[0]).join(","), "/ player:", Object.keys(got[0].player ?? {}).join(",")); shown = true; }
    for (const o of got) {
      const uid = String(o.uid ?? o.player?.uid ?? "");
      if (!uid) continue;
      const m = part.find((x) => String(x.uid) === uid) || {};
      const file = path.join(PLAYERS, `${uid}.json`);
      let old = null;
      try { old = JSON.parse(await fs.readFile(file, "utf8")); } catch {}
      const sp = slimPlayer(o), stats = st.get(uid) ?? old?.stats ?? null;
      const hist = (old?.hist || []).filter((h) => h[0] !== today);
      hist.push([today, sp.base.power ?? m.power ?? null, sp.ranks?.labyrinth ?? null, sp.base.furnace_level ?? m.furnace_level ?? null]);
      const pdb = db?.people?.[uid];
      await writeJSON(file, { updated_at: now, ...sp, stats, hist: hist.slice(-90), first: pdb?.first ?? null, mv: pdb?.mv ?? [] });
      // 一覧の行: [uid, 名前, 同盟, 戦力, 炉Lv, x, y]（x, y は地図用。2026-12-24 追加）
      rows.push([Number(uid), sp.base.nick_name ?? m.nick_name ?? "", sp.base.alliance?.abbr ?? m.abbr ?? "", sp.base.power ?? m.power ?? null, sp.base.furnace_level ?? m.furnace_level ?? null,
        Number.isFinite(sp.base.x) ? sp.base.x : null, Number.isFinite(sp.base.y) ? sp.base.y : null]);
    }
  }
  rows.sort((a, b) => (b[3] || 0) - (a[3] || 0));
  await writeJSON(path.join(PLAYERS, "index.json"), { updated_at: now, date: today, count: rows.length, players: rows });
  log.push(`個人の詳細: ${rows.length}人`);
}

// ---------- 本部・旗の地図（2026-12-31 追加・Frosty だけ） ----------
// /states/{kid}/map の cities・buildings から、同盟ごとの本部・旗・都市の数と総力をまとめて public/data/territory.json に置く。
// 使っていない本部や旗を探すため。毎日の記録（snapshots の territory）にも、同盟ごとの1行を残して動きを見る。
let territoryRows = null;
async function updateTerritory() {
  // ゲーム内の地図を新しく読み直してもらう（1日50回・10分に1回まで）。だめでも前の地図を使う
  try {
    const q = await fetch(`${API_BASE}/states/${KID}/map/refresh?wait=30`, { method: "POST", headers: { Authorization: `Bearer ${API_KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(60000) });
    budget--; console.log(`地図の読み直し: HTTP ${q.status}`);
  } catch (e) { console.warn(`地図の読み直しに失敗: ${e.message}`); }
  const m = await api(`/states/${KID}/map?include=cities,buildings`);
  if (!m) { log.push("本部と旗: 地図なし"); return; }
  const A = new Map();
  const of = (aid) => { const k = String(aid); if (!A.has(k)) A.set(k, { aid, tag: "", name: "", cities: 0, power: 0, hq: [], banners: [], off: [] }); return A.get(k); };
  const al = Array.isArray(m.alliances) ? m.alliances.map((x) => [x.aid ?? x.id, x]) : Object.entries(m.alliances || {});
  for (const [aid, x] of al) { if (aid == null) continue; const o = of(aid); o.tag = x.abbr ?? x.tag ?? x.alliance_abbr ?? o.tag; o.name = x.name ?? o.name; }
  for (const c of m.cities || []) { if (!c.aid) continue; const o = of(c.aid); o.cities++; o.power += Number(c.power) || 0; if (!o.tag) o.tag = c.alliance_abbr ?? ""; }
  let nH = 0, nB = 0;
  for (const b of m.buildings || []) {
    if (!b.aid) continue;
    if (b.type === "headquarters") { of(b.aid).hq.push([b.x, b.y, b.territory ?? null, b.size ?? null]); nH++; }
    else if (b.type === "banner") { of(b.aid)[b.territory === "active" ? "banners" : "off"].push([b.x, b.y]); nB++; }
  }
  // 中の人が動いているか: 1人ずつ「最後に動いた日」を history/activity.json に残す（戦力・溶鉱炉・同盟のどれかが変わった日）。
  // 同盟の合計だけだと、だれも動いていないのか分からないため。people[uid] = [戦力, 溶鉱炉, 同盟ID, 最後に動いた日（まだ動いていなければ null）, 記録を始めた日]
  const AF = path.join(ROOT, "history", "activity.json");
  let act = null; try { act = JSON.parse(await fs.readFile(AF, "utf8")); } catch {}
  act ??= { baseline: today, people: {} };
  const seen = new Set();
  for (const c of m.cities || []) {
    if (c.uid == null) continue;
    const uid = String(c.uid), old = act.people[uid], p = Number(c.power) || 0, f = c.furnace_level ?? null, aid = c.aid ?? null;
    seen.add(uid);
    const moved = old && (old[0] !== p || old[1] !== f || old[2] !== aid);
    act.people[uid] = [p, f, aid, moved ? today : old?.[3] ?? null, old?.[4] ?? today];
    if (!c.aid) continue;
    const o = of(c.aid), d = act.people[uid];
    if (d[3]) { o.moved = (o.moved || 0) + 1; if (!o.last || d[3] > o.last) o.last = d[3]; }
    if (!o.since || d[4] > o.since) o.since = d[4];
  }
  // 地図がほぼ空のときは記録を書かない（取得の失敗で全員が消えるのを防ぐ）
  if (seen.size >= 100 || Object.keys(act.people).length < 100) {
    for (const uid of Object.keys(act.people)) if (!seen.has(uid)) delete act.people[uid];
    act.updated = today; await writeJSON(AF, act);
  }
  const list = [...A.values()].filter((o) => o.cities || o.hq.length || o.banners.length || o.off.length).sort((a, b) => b.power - a.power);
  const fixed = (m.buildings || []).filter((b) => b.type === "facility").map((b) => ({ id: b.id ?? null, name: b.name ?? "", x: b.x, y: b.y, size: b.size ?? null, aid: b.aid ?? null }));
  await writeJSON(path.join(DATA, "territory.json"), { updated_at: now, map_at: m.updated_at ?? null, activity_from: act.baseline, alliances: list, facilities: fixed });
  // 記録の1行: [タグ, 同盟ID, 人数, 総力, 本部の数, 旗（有効）, 旗（無効・建造中）, 記録を始めてから動いた人数, 最後にだれかが動いた日]
  territoryRows = list.map((o) => [o.tag, o.aid, o.cities, o.power, o.hq.length, o.banners.length, o.off.length, o.moved || 0, o.last ?? null]);
  log.push(`本部と旗: ${list.length} 同盟・本部 ${nH}・旗 ${nB}`);
}

// ---------- 本体 ----------
const SVS_ONLY = await svsOnly();
const log = [];
try {
  const usage = await api("/usage", { counted: false });
  const remaining = usage?.daily?.remaining ?? 5000;
  budget = Math.max(0, remaining - (config.daily_safety_margin ?? 50));
  console.log(`本日の残り回数: ${remaining}（今回使える上限: ${budget}）・Frosty: ${usage?.frosty ? "はい" : "いいえ"}`);

  // 0) SvS（失敗しても続ける）
  await updateSvs(usage?.frosty === true);
  if (usage?.frosty === true) {
    try { await updateTerritory(); }
    catch (e) { if (e instanceof BudgetExhausted) throw e; console.error(e); log.push(`本部と旗: 取得に失敗（${e.message}）`); }
  }
  if (SVS_ONLY) { console.log(["SvS の点だけを取りました（SvS の期間中で、全部の取得から5時間以内）", ...log].join("\n")); process.exit(0); }
  if (usage?.frosty === true) {
    try { await updateCalendar(); }
    catch (e) { if (e instanceof BudgetExhausted) throw e; console.error(e); log.push(`イベントカレンダー: 取得に失敗（${e.message}）`); }
  }

  // 1) 王国の概要とランキング
  const body = await api(`/states/${KID}?include=boards&limit=${config.board_limit ?? 100}`);
  if (!body) throw new Error(`王国 ${KID} が見つかりません`);
  const state = pick(body.state ?? body, STATE_FIELDS);
  // 執政官（2026-12-22 追加）。API の説明に項目名がないので、それらしい項目を探す。見つからなければサイト設定の手入力を使う
  {
    const raw = body.state ?? body;
    console.log("王国の項目:", Object.keys(raw || {}).join(","));
    const k = Object.entries(raw || {}).find(([key, v]) => /king|president|governor|ruler|leader/i.test(key) && v && typeof v === "object" && !Array.isArray(v))?.[1];
    if (k) state.president = { name: k.nick_name ?? k.name ?? null, alliance: k.alliance?.abbr ?? k.alliance_abbr ?? (typeof k.alliance === "string" ? k.alliance : null), uid: k.uid ?? null };
  }
  const boards = trimBoards(body.boards ?? body.state?.boards);
  // ランキングの行にアイコンがなければ、上位3人だけプレイヤー情報から探す（失敗しても続ける）
  {
    const firstRaw = firstArray(body.boards ?? body.state?.boards ?? [], ["rows"])[0];
    if (firstRaw) console.log("ランキングの行の項目:", Object.keys(firstArray(firstRaw, ["rows", "entries", "items", "ranks"])[0] || firstRaw).join(","));
    const avCache = new Map();
    let shown = false;
    for (const b of boards) {
      if (b.key === "alliance_power") continue;
      for (const row of b.rows.slice(0, 3)) {
        if (row.avatar || row.uid == null) continue;
        if (!avCache.has(row.uid)) {
          let av = null;
          try {
            const p = await api(`/players/${encodeURIComponent(row.uid)}`);
            if (p && !shown) { console.log("プレイヤー情報の項目:", Object.keys(p.player ?? p).join(",")); shown = true; }
            av = findAvatar(p);
          } catch (e) { if (e instanceof BudgetExhausted) throw e; console.warn(`アイコンの取得に失敗: ${row.uid} ${e.message}`); }
          avCache.set(row.uid, av);
        }
        if (avCache.get(row.uid)) row.avatar = avCache.get(row.uid);
      }
    }
    log.push(`アイコン: ${[...avCache.values()].filter(Boolean).length}/${avCache.size} 人`);
  }
  await writeJSON(path.join(DATA, "state.json"), { updated_at: now, state, boards });
  log.push(`王国 ${KID}: ランキング ${boards.length} 種類`);

  // 2) 上位同盟の名簿
  const tops = rowsOf(boards, "alliance_power").slice(0, config.roster_alliances ?? 12);
  const index = [], allMembers = [];
  for (const a of tops) {
    if (!a.abbr) continue;
    const r = await api(`/alliances/${KID}/${encodeURIComponent(a.abbr)}?include=info,roster`);
    if (!r) { console.warn(`同盟が見つかりません: ${a.abbr}`); continue; }
    const info = r.alliance ?? r.info ?? r;
    const members = firstArray(r.members ?? r.roster ?? r, ["members", "roster"]).map((m) => pick(m, MEMBER_FIELDS));
    await writeJSON(path.join(DATA, "alliances", `${safeTag(a.abbr)}.json`), {
      updated_at: now,
      alliance: pick(info, ["abbr", "name", "power", "power_rank", "count", "leader_name"]),
      members,
    });
    index.push({ tag: a.abbr, count: members.length });
    for (const m of members) allMembers.push({ ...m, abbr: a.abbr });
  }
  await writeJSON(path.join(DATA, "alliances", "index.json"), { updated_at: now, alliances: index });
  log.push(`同盟の名簿: ${index.length} 件`);
  // 2-a) 名簿に載った人の記録（移民・同盟の移動を見つけるため。失敗しても続ける）
  // 2-c) 執政官のアイコン・戦力（2026-12-22 追加。1回）。名前は自動で取れたもの → サイト設定の手入力。名簿から同じ名前の人を探す
  try {
    let site = null;
    try { site = JSON.parse(await fs.readFile(path.join(ROOT, "public", "content", "site.json"), "utf8")); } catch {}
    const name = state.president?.name || site?.president?.name;
    if (name) {
      const m = allMembers.find((x) => x.nick_name === name);
      const inBoard = boards.flatMap((b) => b.rows).find((r) => r.nick_name === name && r.uid != null);
      const uid = state.president?.uid ?? m?.uid ?? inBoard?.uid ?? null;
      const r = uid != null ? await api(`/players/${encodeURIComponent(uid)}?id_type=uid&include=base`) : null;
      const pl = r?.player ?? null;
      await writeJSON(path.join(DATA, "president.json"), {
        updated_at: now, name, uid, alliance: pl?.alliance?.abbr ?? m?.abbr ?? null,
        avatar: pl?.avatar_url ?? findAvatar(pl) ?? null, power: pl?.power ?? m?.power ?? null, furnace_level: pl?.furnace_level ?? m?.furnace_level ?? null,
      });
      log.push(`執政官: ${name}（${uid != null ? "名簿で見つかった" : "名簿に見つからない"}）`);
    }
  } catch (e) { if (e instanceof BudgetExhausted) throw e; console.error(e); log.push(`執政官: 取得に失敗（${e.message}）`); }
  try { await updatePeople(allMembers, index.length === tops.filter((a) => a.abbr).length, config.roster_alliances ?? 12); }
  catch (e) { console.error(e); log.push(`名簿の記録: 失敗（${e.message}）`); }

  // 2-b) 施設（砦・拠点など）の持ち主。失敗しても他のデータは保存する
  try {
    const fb = await api(`/states/${KID}/facilities`);
    const items = firstArray(fb, ["facilities", "items", "data", "results"]).map((f) => {
      // 画像の URL など、サイトで使わない大きな項目は落とす
      const out = {};
      for (const [k, v] of Object.entries(f || {})) if (!/_url$|^avatar|^icon|^image/.test(k)) out[k] = v;
      return out;
    });
    await writeJSON(path.join(DATA, "facilities.json"), { updated_at: now, facilities: items });
    log.push(`施設: ${items.length} 件`);
  } catch (e) {
    if (e instanceof BudgetExhausted) throw e;
    console.error(e);
    log.push(`施設: 取得に失敗（${e.message}）`);
  }

  // 3) 毎日の記録（小さくまとめてリポジトリに残す）
  const slim = (rows, n) => rows.slice(0, n).map((r) => [r.uid ?? null, r.nick_name ?? "", r.alliance_abbr ?? "", r.score ?? null]);
  const snapshot = {
    date: today,
    state: pick(state, ["power", "avg_power", "power_rank", "player_count", "alliance_count", "labyrinth"]),
    alliances: rowsOf(boards, "alliance_power").slice(0, 30).map((r) => [r.abbr, r.name ?? "", r.score ?? null, r.member_count ?? null, r.leader_name ?? ""]),
    labyrinth: slim(rowsOf(boards, "labyrinth"), 100),
    power: slim(rowsOf(boards, "personal_power"), 100),
    ...(territoryRows ? { territory: territoryRows } : {}),
  };
  await writeJSON(path.join(SNAP, `${today}.json`), snapshot);
  log.push(`記録: ${today}`);

  // 5) 個人の詳細（2026-12-24 追加）。戦力の上位600人を1日1回。1人2回（詳細・戦力の内訳）で約1,200回・約20分
  try { await updatePlayers(allMembers); }
  catch (e) { if (e instanceof BudgetExhausted) log.push(`個人の詳細: 途中で終了（${e.message}）`); else { console.error(e); log.push(`個人の詳細: 失敗（${e.message}）`); } }
} catch (e) {
  if (e instanceof BudgetExhausted) log.push(`途中終了: ${e.message}（続きは次回）`);
  else { console.error(e); process.exitCode = 1; log.push(`エラー: ${e.message}`); }
}

// 4) サイト用に直近の記録をまとめる（API は使わない）
try { await import("./build-history.mjs"); } catch (e) { console.error(e); }

await writeJSON(path.join(DATA, "meta.json"), { updated_at: now, kid: KID, log });
console.log(log.join("\n"));
