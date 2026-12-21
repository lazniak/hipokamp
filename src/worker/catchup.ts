// Nadrabianie: hooki Stop i SessionEnd bywają ucięte (limit czasu SessionEnd, zamknięte okno, awaria).
// Transkrypt jest trwałą kolejką, a offset w bazie jej potwierdzeniem, więc worker co jakiś czas dociąga
// to, czego hooki nie zdążyły, i buduje brakujące podsumowania sesji.
import { pruneOpencodeTranscripts } from "../capture/harnesses.ts";
import { ingestTranscript } from "../capture/ingest.ts";
import { buildSessionSummary } from "../capture/summary.ts";
import { paths, refreshConfig } from "../config.ts";
import { getMeta, setMeta } from "../db/db.ts";
import type { Repo } from "../db/repo.ts";
import { lastTurnFinal, listTranscripts } from "../importers/backfill.ts";
import { log } from "../log.ts";

/**
 * Klucz w meta: pliki, w których ostatnia próba nic nie przesunęła (tura w toku), jako ścieżka → rozmiar i tryb
 * zamykania przy próbie. W bazie, nie w procesie: worker wyłącza się po bezczynności, a po każdym starcie czytałby
 * takie pliki od nowa.
 */
const WAITING_KEY = "catchup_waiting";

function loadWaiting(repo: Repo): { raw: string; map: Map<string, string> } {
  const raw = getMeta(repo.db, WAITING_KEY) ?? "{}";
  try {
    const o = JSON.parse(raw);
    const map = new Map<string, string>();
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) if (typeof v === "string") map.set(k, v);
    return { raw, map };
  } catch {
    return { raw, map: new Map() };
  }
}

export type CatchUpOpts = { windowHours?: number; quietMin?: number; maxFiles?: number };
export type CatchUpResult = { files: number; inserted: number; summaries: number };

/** Okno odczytu jednego kroku (pamięć jednego odczytu); plik i tak przechodzi do 24 MB na przebieg. */
const STEP_BYTES = 1024 * 1024;
const PASS_BYTES = 24 * 1024 * 1024;

/**
 * Cały przebieg synchronicznie: CLI, testy i wątek nadrabiania (catchup-thread.ts). Worker woła catchUpInThread:
 * przebieg czyta katalogi transkryptów (stat każdego pliku), okna transkryptów i pliki zmienione w turach (odciski),
 * a na zimnym dysku, zaraz po starcie workera, to sekundy I/O, których oddechy między krokami nie tną.
 */
export function catchUp(repo: Repo, opts: CatchUpOpts = {}): CatchUpResult {
  const res = { files: 0, inserted: 0, summaries: 0 };
  const now = Date.now();
  const windowMs = (opts.windowHours ?? 48) * 3_600_000;
  const quietMs = (opts.quietMin ?? 3) * 60_000;
  const saved = loadWaiting(repo);
  const waiting = saved.map;
  const recent = listTranscripts().filter((f) => now - f.mtime <= windowMs);
  for (const f of recent) {
    if (res.files >= (opts.maxFiles ?? 20)) break;
    // tylko już ciche (w aktywnej sesji pracują hooki)
    if (now - f.mtime < quietMs) continue;
    const s = repo.getSession(f.sessionId);
    if (s && s.transcript_offset >= f.size) {
      waiting.delete(f.path);
      continue;
    }
    // ostatnia tura tylko skończona, po SessionEnd albo po 12 h ciszy (zob. lastTurnFinal)
    const final = lastTurnFinal(s, f, now);
    // plik bez zmian od próby, która nic nie dała: nie czytamy go od nowa co 10 minut i nie zjada limitu plików
    const stamp = `${f.size}:${final}`;
    if (waiting.get(f.path) === stamp) continue;
    const before = s?.transcript_offset ?? 0;
    // okna po 1 MB zamiast jednego na 24 MB (offset w bazie to ciągłość)
    let r = ingestTranscript(repo, {
      sessionId: f.sessionId,
      transcriptPath: f.path,
      final,
      source: "live",
      maxBytes: STEP_BYTES,
    });
    let inserted = r.inserted.length;
    while (!r.done && r.offset - before < PASS_BYTES) {
      const at = r.offset;
      r = ingestTranscript(repo, { sessionId: f.sessionId, transcriptPath: f.path, final, source: "live", maxBytes: STEP_BYTES });
      inserted += r.inserted.length;
      if (r.offset <= at) break;
    }
    res.files++;
    res.inserted += inserted;
    // bez nowych linii nic tu więcej nie zrobimy: zostaje tura w toku (okno doszło do końca) albo brak postępu
    if (r.offset < f.size && (r.done || r.offset <= before)) waiting.set(f.path, stamp);
    else waiting.delete(f.path);
    // tura domknięta po fakcie: podsumowanie zbudowane wcześniej (po 30 min ciszy) jeszcze jej nie zna
    // (SQL poza repo.ts: jedno sprawdzenie potrzebne tylko tutaj)
    if (
      inserted &&
      repo.db.query("SELECT 1 FROM summaries WHERE session_id = ? AND source = 'digest'").get(f.sessionId) &&
      buildSessionSummary(repo, f.sessionId)
    )
      res.summaries++;
  }
  // pliki spoza okna nadrabiania już nie wrócą: ich wpisy wypadają, więc pamięć nie rośnie
  const inWindow = new Set(recent.map((f) => f.path));
  for (const p of [...waiting.keys()]) if (!inWindow.has(p)) waiting.delete(p);
  const raw = JSON.stringify(Object.fromEntries(waiting));
  if (raw !== saved.raw) setMeta(repo.db, WAITING_KEY, raw);
  // sesje bez podsumowania (SessionEnd ucięty albo nie przyszedł): po 30 min ciszy
  const rows = repo.db
    .query(
      `SELECT s.id FROM sessions s
       WHERE COALESCE(s.last_activity_at, s.started_at) BETWEEN ? AND ?
         AND EXISTS (SELECT 1 FROM observations o WHERE o.session_id = s.id AND o.source IN ('digest','backfill','agent'))
         AND NOT EXISTS (SELECT 1 FROM summaries m WHERE m.session_id = s.id AND m.source = 'digest')
       LIMIT 20`,
    )
    .all(now - windowMs, now - 30 * 60_000) as { id: string }[];
  for (const r of rows) {
    if (buildSessionSummary(repo, r.id)) res.summaries++;
  }
  // stare, przeczytane do końca transkrypty pluginu OpenCode (kopie rozmów poza OpenCode): capture.opencodeKeepDays
  const pruned = pruneOpencodeTranscripts(
    refreshConfig(),
    (id, size) => (repo.getSession(id)?.transcript_offset ?? -1) >= size,
    now,
  );
  if (pruned) log.info("nadrabianie: usunięte stare transkrypty OpenCode", { pruned });
  if (res.inserted || res.summaries) log.info("nadrabianie", res);
  return res;
}

/**
 * Wątek nadrabiania: jeden na proces, startuje przy pierwszym przebiegu i żyje do końca procesu (jak wątki
 * embeddingów). Nowy wątek na każdy przebieg z `terminate()` po nim zostawiał w Bun 1.3 na Windows ok. 23 MB na wątek,
 * czyli przy przebiegu co 10 min ponad 1 GB po 8 h pracy. Wątek, który padnie albo się zakończy, odrzuca przebieg
 * w toku, a następny przebieg stawia nowy.
 */
let thread: { w: Worker; url: string } | null = null;
let seq = 0;
let started = 0;
/** Ile wątków nadrabiania postawił ten proces (test: przebiegi nie stawiają nowego wątku). */
export const catchUpThreadsStarted = () => started;
/**
 * Limit jednego przebiegu: wątek, który zawiśnie (stat na zawieszonym udziale sieciowym albo pliku w chmurze), nie
 * trzyma blokady przebiegu okresowego (nadrabianie, sen, kopia, wyłączenie po bezczynności) do restartu workera.
 * `terminate()` w trakcie transakcji jest bezpieczne: SQLite wycofuje ją z WAL i zwalnia blokadę zapisu.
 */
const PASS_TIMEOUT_MS = 15 * 60_000;
const waiting = new Map<number, { resolve: (r: CatchUpResult) => void; reject: (e: Error) => void }>();

function dropThread(w: Worker, err: Error): void {
  if (thread?.w !== w) return;
  thread = null;
  for (const p of waiting.values()) p.reject(err);
  waiting.clear();
  try {
    w.terminate();
  } catch {}
}

function catchUpThread(url: string): Worker {
  if (thread?.url === url) return thread.w;
  if (thread) dropThread(thread.w, new Error("wątek nadrabiania zastąpiony"));
  // środowisko z chwili startu wątku: bez tej opcji Bun daje wątkowi środowisko z chwili startu procesu
  // (HIPOKAMP_HOME, CLAUDE_CONFIG_DIR ustawione później w testach wskazałyby inne transkrypty i logi)
  const w = new Worker(url, { env: { ...process.env } } as WorkerOptions);
  started++;
  w.onmessage = (e: MessageEvent<{ id: number; ok: boolean; error?: string } & CatchUpResult>) => {
    const { id, ok, error, ...r } = e.data;
    const p = waiting.get(id);
    if (!p) return;
    waiting.delete(id);
    if (!waiting.size) (w as unknown as { unref?: () => void }).unref?.();
    if (ok) p.resolve(r);
    else p.reject(new Error(error));
  };
  w.onerror = (e) => dropThread(w, new Error(`wątek nadrabiania: ${e.message ?? e}`));
  // wątek skończył się bez odpowiedzi: bez tego blokada przebiegu okresowego (nadrabianie, sen, kopia) wisiałaby
  w.addEventListener("close", () => dropThread(w, new Error("wątek nadrabiania zakończył się bez wyniku")));
  // bezczynny wątek nie trzyma procesu (worker kończy się sam po bezczynności); w trakcie przebiegu trzyma (ref)
  (w as unknown as { unref?: () => void }).unref?.();
  thread = { w, url };
  return w;
}

/**
 * Przebieg w osobnym wątku (Bun Worker, nie proces) z własnym połączeniem do bazy: pętla zdarzeń workera tylko czeka
 * na wynik. Zapisy idą jak z każdego innego połączenia (hooki, MCP): blokada zapisu SQLite i CAS offsetu w ingest.
 */
export function catchUpInThread(
  opts: CatchUpOpts = {},
  /** ścieżka liczona tutaj, nie w wątku (środowisko wątku jest z chwili jego startu); testy podają własną bazę */
  dbPath = paths.db(),
  /** skrypt wątku (testy podstawiają wątek, który kończy się bez odpowiedzi) */
  threadUrl = new URL("./catchup-thread.ts", import.meta.url).href,
): Promise<CatchUpResult> {
  return new Promise((resolve, reject) => {
    const w = catchUpThread(threadUrl);
    const id = ++seq;
    const timer = setTimeout(
      () => dropThread(w, new Error(`wątek nadrabiania: limit czasu ${PASS_TIMEOUT_MS / 60_000} min`)),
      PASS_TIMEOUT_MS,
    );
    // zegar nie trzyma procesu: w trakcie przebiegu trzyma go wątek (ref), a po nim zegar i tak jest zdjęty
    timer.unref?.();
    const done = () => clearTimeout(timer);
    waiting.set(id, {
      resolve: (r) => {
        done();
        resolve(r);
      },
      reject: (e) => {
        done();
        reject(e);
      },
    });
    (w as unknown as { ref?: () => void }).ref?.();
    w.postMessage({ id, dbPath, opts });
  });
}
