// Spike (T-65): skąd timeouty wektora zapytania (EmbedTimeoutError, 600 ms) w ścieżce hooka promptu.
// Mierzy na prawdziwym modelu i prawdziwych promptach (baza tylko do odczytu), przez ten sam ThreadEmbedder co worker:
//   A) zapytanie w wolnym wątku: czas od długości w tokenach,
//   B) zapytanie wysłane, gdy wątek liczy wektory nowych notatek (partia 16, jak pętla wektorów),
//   C) pierwsze zapytanie po zwolnieniu modelu (zimny start).
// Własny HIPOKAMP_HOME w katalogu tymczasowym (modele przez junction do prawdziwego katalogu modeli, nic nie pobiera).
// Uruchomienie: bun spikes/embed-query-latency.ts [ścieżka bazy] [liczba promptów]
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const realHome = join(homedir(), ".hipokamp");
const dbPath = process.argv[2] ?? join(realHome, "hipokamp.db");
const N = Number(process.argv[3] ?? 80);
const home = mkdtempSync(join(tmpdir(), "hipokamp-spike-"));
mkdirSync(home, { recursive: true });
if (process.platform === "win32") execFileSync("cmd", ["/c", "mklink", "/J", join(home, "models"), join(realHome, "models")]);
else execFileSync("ln", ["-s", join(realHome, "models"), join(home, "models")]);
process.env.HIPOKAMP_HOME = home;
// warianty bez zmiany kodu: HIPOKAMP_SPIKE_EMBED='{"queryMaxTokens":0,"passageThreads":0}'
if (process.env.HIPOKAMP_SPIKE_EMBED)
  writeFileSync(join(home, "config.json"), JSON.stringify({ embed: JSON.parse(process.env.HIPOKAMP_SPIKE_EMBED) }));

const { loadConfig } = await import("../src/config.ts");
const { ThreadEmbedder } = await import("../src/index/embed-client.ts");
const { passageText } = await import("../src/index/embedder.ts");
const tf = await import("@huggingface/transformers");
tf.env.cacheDir = join(home, "models");
const cfg = loadConfig().embed;
const tok = await tf.AutoTokenizer.from_pretrained(cfg.model);
const ntok = (s: string) => tok(s, { truncation: false }).input_ids.dims[1] as number;

const db = new Database(dbPath, { readonly: true });
// zapytanie jak w promptContext (src/recall/context.ts)
const toQuery = (p: string) => (p.length > 1500 ? `${p.slice(0, 1000)}\n${p.slice(-400)}` : p);
const prompts = (db.query("SELECT text FROM prompts WHERE length(text) >= 12 ORDER BY id DESC LIMIT ?").all(N * 3) as { text: string }[])
  .map((r) => toQuery(r.text.trim()))
  .filter((t, i, a) => a.indexOf(t) === i)
  .slice(0, N);
const notes = (db.query("SELECT * FROM observations ORDER BY id DESC LIMIT 64").all() as any[]).map(passageText);
db.close();

const q = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : NaN;
};
const stats = (label: string, ms: number[]) =>
  console.log(`${label.padEnd(34)} n ${String(ms.length).padStart(3)}  p50 ${q(ms, 0.5)}  p95 ${q(ms, 0.95)}  max ${q(ms, 1)}  >600 ${ms.filter((m) => m > 600).length}`);

const emb = new ThreadEmbedder(cfg);
let salt = 0;
// unikalny tekst (pamięć podręczna zapytań w kliencie i w modelu nie może trafić)
const query = async (t: string) => {
  const t0 = performance.now();
  await emb.embed([`${t} ${++salt}`], "query");
  return performance.now() - t0;
};
await emb.embed(["rozgrzewka"], "query");
await emb.embed(notes.slice(0, 4), "passage");

// A: wolny wątek
const rows: { tokens: number; ms: number }[] = [];
for (const p of prompts) rows.push({ tokens: ntok(p), ms: await query(p) });
console.log(
  `\nA) zapytanie w wolnym wątku (${cfg.model} ${cfg.dtype}/${cfg.device}), queryMaxTokens ${cfg.queryMaxTokens}, passageThreads ${cfg.passageThreads}; kubełki: tokeny przed przycięciem`,
);
for (const [lo, hi] of [
  [0, 64],
  [64, 160],
  [160, 320],
  [320, 9999],
])
  stats(`  tokenów ${lo}-${hi}`, rows.filter((r) => r.tokens >= lo && r.tokens < hi).map((r) => r.ms));
stats("  wszystkie", rows.map((r) => r.ms));

// B: zapytanie w trakcie wektorów nowych notatek (partia 16 jak BATCH w embedloop)
const busy: number[] = [];
const passBatch: number[] = [];
for (let i = 0; i < Math.min(30, prompts.length); i++) {
  const batch = notes.slice((i * 16) % 48, ((i * 16) % 48) + 16).map((t) => `${t} ${++salt}`);
  const t0 = performance.now();
  const pj = emb.embed(batch, "passage").then(() => passBatch.push(performance.now() - t0));
  await Bun.sleep(Math.random() * 400);
  busy.push(await query(prompts[i]));
  await pj;
}
console.log("\nB) zapytanie, gdy wątek liczy partię 16 notatek");
stats("  zapytanie", busy);
stats("  partia notatek (całość)", passBatch);
console.log("\nqueryStats (jak /api/health.queryEmbedMs):", JSON.stringify(emb.queryStats()));

emb.dispose();
// najpierw samo dowiązanie (rmdir na junction zdejmuje link, nie treść), dopiero potem katalog tymczasowy:
// rekurencyjne kasowanie z żywym junction mogłoby wejść w prawdziwe modele
const link = join(home, "models");
if (process.platform === "win32") execFileSync("cmd", ["/c", "rmdir", link]);
else rmSync(link);
if (existsSync(link)) throw new Error(`dowiązanie ${link} nadal istnieje: katalogu tymczasowego nie kasuję`);
rmSync(home, { recursive: true, force: true });
process.exit(0);
