// Strona workera wątków embeddingów: ta sama rola co Embedder (embed, loaded, warm, device), ale modele liczą
// w osobnych wątkach (embed-thread.ts), więc pętla zdarzeń workera odpowiada hookom także w trakcie liczenia wektorów.
// Trzy wątki: „zapytania” (tylko zapytania, model zapytań), „notatki” (wektory nowych notatek, ten sam model w osobnej
// kopii z mniejszą liczbą wątków ONNX, `embed.passageThreads`) i „masowy” (zaległość, model masowy, na GPU partie po 64).
// Zapytanie nie czeka więc ani na kawałek notatki (bge-m3 q8 na CPU ok. 0,9 s na długą notatkę; T-65: gdy oba szły
// jednym wątkiem, zapytanie w trakcie wektorów notatek miało medianę 1,4 s i 25 z 30 przekroczeń 600 ms), ani na
// kawałek masowy (na DirectML ok. 2 s, przy kompilacji kształtu albo ładowaniu modelu dłużej). Gdy wątek notatek jest
// wyłączony po zawieszeniach, wektory notatek wracają do wątku zapytań (z niższym priorytetem).
// Wątek startuje przy pierwszym użyciu i żyje do końca procesu; model zwalnia się w nim po bezczynności.
// Nigdy terminate(): Bun 1.3 pada (NAPI FATAL ERROR w onnxruntime_binding) przy zamykaniu wątku z załadowanym
// onnxruntime-node, także po zwolnieniu sesji. Zwolnienie modelu w wątku i process.exit() z żywym wątkiem są bezpieczne.
// Wątek, który przy zleceniach w toku nie daje pulsu dłużej niż próg roli (zapytania 2 min; masowy 10 min, bo zimna
// kompilacja jednego kształtu DirectML to prawie minuta ciszy, a karta bywa zajęta przez inne programy), jest porzucany
// bez terminate: zlecenia dostają błąd, stary wątek po odblokowaniu porzuca kolejkę i zwalnia modele (`abandon`),
// a następne zlecenie startuje nowy wątek. Po RESTART_LIMIT porzuceniach w godzinie rola jest wyłączona do restartu
// workera (ostrzeżenie w logu i w /api/health): pętla wektorów liczy wtedy zaległość zwykłym wątkiem, a hooki idą na FTS.
import type { EmbedConfig } from "../config.ts";
import { log } from "../log.ts";
import type { EmbedMode, JobInfo, ThreadIn, ThreadOut } from "./embed-thread.ts";

type Role = "zapytania" | "notatki" | "masowy";
const ROLES: Role[] = ["zapytania", "notatki", "masowy"];
/** Tyle ostatnich zapytań wchodzi do statystyk czasu wektora zapytania (/api/health). */
const QUERY_STATS = 200;
/** Porzuceń zawieszonego wątku na godzinę, po których rola jest wyłączona do restartu workera. */
const RESTART_LIMIT = 3;

interface Pending {
  role: Role;
  res: (v: Done) => void;
  rej: (e: Error) => void;
  /** chwila wysłania do wątku */
  at: number;
}

/** Wynik zlecenia z czasami z wątku i całkowitym czasem po stronie workera. */
interface Done {
  vecs: Float32Array[];
  info: JobInfo;
  ms: number;
}

/** Jedno zapytanie w statystykach: czasy z wątku, całość po stronie workera i czy wołający dostał timeout. */
interface QuerySample extends JobInfo {
  ms: number;
  late: boolean;
}

/** Zapytanie nie dostało wektora w limicie czasu (wołający idzie dalej na samym FTS). */
export class EmbedTimeoutError extends Error {
  constructor(ms: number) {
    super(`wektor zapytania: brak odpowiedzi w ${ms} ms`);
    this.name = "EmbedTimeoutError";
  }
}

export class ThreadEmbedder {
  private threads: Record<Role, Worker | null> = { zapytania: null, notatki: null, masowy: null };
  private heard: Record<Role, number> = { zapytania: 0, notatki: 0, masowy: 0 };
  private pending = new Map<number, Pending>();
  private seq = 0;
  // to samo zapytanie bywa liczone kilka razy pod rząd (prompt: w projekcie i globalnie); trafienie nie czeka na wątek
  private queryCache = new Map<string, Float32Array>();
  /** zapytania w toku: drugie wyszukiwanie tym samym tekstem czeka na to samo zlecenie */
  private inflight = new Map<string, Promise<Float32Array[]>>();
  /** ostatnie zapytania (czasy z wątku): /api/health i log spóźnień */
  private samples: QuerySample[] = [];
  /** zapytania, na które wołający nie doczekał (EmbedTimeoutError) od startu workera */
  private timeouts = 0;
  /** ostatnie podtrzymanie modelu zapytań (touch) */
  private touched = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** bez pulsu dłużej niż tyle przy zleceniach w toku = wątek wisi */
  private hangMs: Record<Role, number>;
  /** chwile porzuceń zawieszonego wątku (ostatnia godzina) */
  private abandoned: Record<Role, number[]> = { zapytania: [], notatki: [], masowy: [] };
  /** role wyłączone po zbyt wielu porzuceniach (do restartu workera): powód */
  readonly disabled: Partial<Record<Role, string>> = {};
  /** model zapytań załadowany w wątku */
  loaded = false;
  device: string;
  bulkDevice: string | null = null;

  constructor(
    readonly cfg: EmbedConfig,
    opts: { hangMs?: number; bulkHangMs?: number } = {},
  ) {
    this.device = cfg.device;
    this.hangMs = { zapytania: opts.hangMs ?? 120_000, notatki: opts.hangMs ?? 120_000, masowy: opts.bulkHangMs ?? 600_000 };
  }

  /** Wektory masowe wyłączone (wątek masowy wisiał za często): zaległość liczy zwykły wątek. */
  get bulkDisabled(): boolean {
    return !!this.disabled.masowy;
  }

  get modelId(): string {
    return `${this.cfg.model}`;
  }

  /** Zlecenia w toku (wysłane do wątków, bez odpowiedzi). */
  get queued(): number {
    return this.pending.size;
  }

  private thread(role: Role): Worker {
    const cur = this.threads[role];
    if (cur) return cur;
    // bieżące środowisko procesu (Bun bez tej opcji daje wątkowi środowisko z chwili startu procesu)
    const w = new Worker(new URL("./embed-thread.ts", import.meta.url).href, { env: { ...process.env } } as WorkerOptions);
    w.onmessage = (e: MessageEvent<ThreadOut>) => this.onMessage(role, w, e.data);
    w.onerror = (e) => {
      log.error(`wątek embeddingów (${role}): błąd`, String(e.message ?? e));
      this.reset(role, w, new Error(`wątek embeddingów: ${e.message ?? e}`));
    };
    // wątek zakończony sam (błąd poza kolejką): następne zlecenie startuje nowy
    w.addEventListener("close", () => this.reset(role, w, new Error("wątek embeddingów zakończony")));
    // wątek nie trzyma procesu przy życiu (worker kończy się sam po bezczynności)
    (w as unknown as { unref?: () => void }).unref?.();
    this.threads[role] = w;
    this.heard[role] = performance.now();
    w.postMessage({
      op: "init",
      beatMs: Math.min(5000, Math.max(50, this.hangMs[role] / 4)),
      threads: role === "notatki" ? Math.max(0, this.cfg.passageThreads ?? 0) : 0,
    } satisfies ThreadIn);
    return w;
  }

  /**
   * Strażnik działa tylko przy zleceniach w toku i trzyma wtedy proces (ktoś czeka na wynik). Zegar bez odniesienia
   * (unref) Bun pomija, gdy nic innego nie trzyma pętli, i zawieszony wątek nie zostałby wykryty.
   */
  private watch(): void {
    if (!this.pending.size) {
      if (this.watchdog) clearInterval(this.watchdog);
      this.watchdog = null;
    } else {
      const every = Math.min(10_000, Math.max(25, Math.min(...Object.values(this.hangMs)) / 4));
      this.watchdog ??= setInterval(() => this.checkHang(), every);
    }
  }

  private checkHang(): void {
    const now = performance.now();
    for (const role of ROLES) {
      const w = this.threads[role];
      if (!w || now - this.heard[role] <= this.hangMs[role]) continue;
      if (![...this.pending.values()].some((p) => p.role === role)) continue;
      const s = Math.round((now - this.heard[role]) / 1000);
      // stary wątek dostaje polecenie porzucenia kolejki i zwolnienia modeli: wykona je, gdy się odblokuje
      // (bez tego dokańczałby kolejkę równolegle z nowym wątkiem i trzymał model do końca procesu)
      try {
        w.postMessage({ op: "abandon" } satisfies ThreadIn);
      } catch {}
      const recent = this.abandoned[role].filter((t) => now - t < 3_600_000);
      recent.push(now);
      this.abandoned[role] = recent;
      if (recent.length >= RESTART_LIMIT) {
        this.disabled[role] =
          `wątek ${role} wisiał ${recent.length} razy w godzinie (ostatnio ${s} s bez odpowiedzi): wyłączony do restartu workera`;
        log.error(`wątek embeddingów: ${this.disabled[role]}`);
      } else log.error(`wątek embeddingów (${role}) nie odpowiada od ${s} s: porzucam go`);
      this.reset(role, w, new Error("wątek embeddingów nie odpowiada"));
    }
  }

  private onMessage(role: Role, w: Worker, m: ThreadOut): void {
    // porzucony wątek (zawieszony) może jeszcze coś przysłać: jego stan i wyniki już nas nie dotyczą
    if (this.threads[role] !== w) return;
    this.heard[role] = performance.now();
    if (m.op === "beat") return;
    if (m.op === "state") {
      if (role === "zapytania") {
        this.loaded = m.loaded;
        this.device = m.device;
      } else if (role === "masowy") this.bulkDevice = m.bulkDevice;
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    this.watch();
    if (m.op === "done") p.res({ vecs: m.vecs, info: m.info, ms: performance.now() - p.at });
    else p.rej(new Error(m.error));
  }

  /** Odrzuca zlecenia wątku i zapomina go (bez terminate, zob. nagłówek). */
  private reset(role: Role, w: Worker, err: Error): void {
    if (this.threads[role] !== w) return;
    this.threads[role] = null;
    if (role === "zapytania") this.loaded = false;
    else if (role === "masowy") this.bulkDevice = null;
    for (const [id, p] of this.pending)
      if (p.role === role) {
        this.pending.delete(id);
        p.rej(err);
      }
    this.watch();
  }

  private send(role: Role, m: ThreadIn): void {
    this.thread(role).postMessage(m);
  }

  /** Zaczyna ładować model zapytań w wątku (bez czekania). */
  warm(): void {
    if (this.loaded || this.disabled.zapytania) return;
    this.send("zapytania", { op: "warm" });
  }

  /**
   * Ruch hooków (sesja pracuje): model zapytań ma być gotowy na następny prompt. Ładuje zimny model i odsuwa jego
   * zwolnienie po bezczynności (`idleUnloadMin` liczy się od ostatniego hooka, nie od ostatniego zapytania).
   * Dawniej robiły to przy okazji wektory nowych notatek, liczone tym samym modelem. Najwyżej raz na minutę.
   */
  touch(): void {
    const now = performance.now();
    if (this.disabled.zapytania || (this.loaded && now - this.touched < 60_000)) return;
    this.touched = now;
    this.send("zapytania", { op: "warm" });
  }

  /**
   * Czas wektora zapytania z ostatnich zapytań (QUERY_STATS): całość po stronie workera i jej składniki z wątku
   * (czekanie w kolejce, ładowanie modelu, liczenie), tokeny, zimne starty i liczba timeoutów od startu workera.
   */
  queryStats(): Record<string, unknown> | null {
    const s = this.samples;
    if (!s.length) return this.timeouts ? { n: 0, timeouts: this.timeouts } : null;
    const pick = (k: "ms" | "waitMs" | "loadMs" | "runMs" | "tokens") => {
      const v = s.map((x) => x[k]).sort((a, b) => a - b);
      const at = (p: number) => Math.round(v[Math.min(v.length - 1, Math.floor(p * v.length))]);
      return { p50: at(0.5), p95: at(0.95), max: Math.round(v[v.length - 1]) };
    };
    return {
      n: s.length,
      timeouts: this.timeouts,
      late: s.filter((x) => x.late).length,
      cold: s.filter((x) => x.cold).length,
      ms: pick("ms"),
      waitMs: pick("waitMs"),
      loadMs: pick("loadMs"),
      runMs: pick("runMs"),
      tokens: pick("tokens"),
    };
  }

  private sample(d: Done, late: boolean): void {
    this.samples.push({ ...d.info, ms: d.ms, late });
    if (this.samples.length > QUERY_STATS) this.samples.shift();
    if (late)
      log.warn("wektor zapytania spóźniony", {
        ms: Math.round(d.ms),
        kolejka: Math.round(d.info.waitMs),
        ladowanie: Math.round(d.info.loadMs),
        liczenie: Math.round(d.info.runMs),
        tokeny: d.info.tokens,
        zimny: d.info.cold,
      });
  }

  /**
   * Wektory znormalizowane. Priorytet w wątku: zapytania (0) przed wektorami notatek (1).
   * mode „bulk”: osobny wątek z modelem masowym (DirectML fp16, stałe kształty), zwalnianym przez releaseBulk().
   * `timeoutMs`: limit dla wołającego (ścieżki hooków); wynik spóźniony i tak trafia do pamięci podręcznej zapytań.
   * `sample: false`: bez statystyk zapytań (rozgrzewka przy starcie to ładowanie modelu, nie zapytanie użytkownika).
   */
  embed(
    texts: string[],
    kind: "query" | "passage",
    opts: { mode?: EmbedMode; prio?: number; timeoutMs?: number; sample?: boolean } = {},
  ): Promise<Float32Array[]> {
    if (!texts.length) return Promise.resolve([]);
    const mode = opts.mode ?? "query";
    const cacheable = kind === "query" && texts.length === 1 && mode === "query";
    let job: Promise<Float32Array[]>;
    /** czasy z wątku (tylko zapytanie wysłane w tym wywołaniu): statystyki i log spóźnień */
    let done: Promise<Done> | null = null;
    if (cacheable) {
      const hit = this.queryCache.get(texts[0]);
      // trafienie też przez makrozadanie: prompt szuka w projekcie i zaraz globalnie, a bez tej przerwy oba
      // wyszukiwania (FTS do ok. 0,2 s każde) szłyby jednym blokiem pętli zdarzeń
      if (hit) return new Promise((res) => setTimeout(() => res([hit]), 0));
      const running = this.inflight.get(texts[0]);
      if (running) job = running;
      else {
        done = this.request(texts, kind, mode, opts.prio);
        job = done.then((d) => {
          this.queryCache.set(texts[0], d.vecs[0]);
          if (this.queryCache.size > 32) this.queryCache.delete(this.queryCache.keys().next().value!);
          return d.vecs;
        });
      }
      if (!this.inflight.has(texts[0])) {
        this.inflight.set(texts[0], job);
        const drop = () => this.inflight.delete(texts[0]);
        job.then(drop, drop);
      }
    } else job = this.request(texts, kind, mode, opts.prio).then((d) => d.vecs);
    const ms = opts.timeoutMs;
    let late = false;
    done?.then(
      (d) => {
        if (opts.sample !== false) this.sample(d, late);
      },
      // timeout bez spóźnionego wyniku (wołający już poszedł na FTS, a WARN o timeoucie jest wyciszony): jedna linia
      (e) => {
        if (late) log.warn("wektor zapytania po timeoucie nieudany", String((e as Error)?.message ?? e));
      },
    );
    if (!ms) return job;
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        late = true;
        this.timeouts++;
        // wspólne zlecenie z innym wywołaniem (ten sam tekst): rozbicie czasu zapisze tamto, tu tylko ślad timeoutu
        if (!done) log.warn(`wektor zapytania: brak odpowiedzi w ${ms} ms (wspólne zlecenie)`);
        rej(new EmbedTimeoutError(ms));
      }, ms);
      job.then(
        (v) => {
          clearTimeout(t);
          res(v);
        },
        (e) => {
          clearTimeout(t);
          rej(e);
        },
      );
    });
  }

  /** Wątek zlecenia: masowo „masowy”, wektory notatek „notatki” (wyłączony: „zapytania”), zapytania „zapytania”. */
  private roleOf(kind: "query" | "passage", mode: EmbedMode): Role {
    if (mode === "bulk") return "masowy";
    if (kind === "passage" && !this.disabled.notatki) return "notatki";
    return "zapytania";
  }

  private request(texts: string[], kind: "query" | "passage", mode: EmbedMode, prio?: number): Promise<Done> {
    const id = ++this.seq;
    const role = this.roleOf(kind, mode);
    const off = this.disabled[role];
    if (off) return Promise.reject(new Error(`wektory wyłączone: ${off}`));
    return new Promise<Done>((res, rej) => {
      this.pending.set(id, { role, res, rej, at: performance.now() });
      try {
        this.send(role, { op: "embed", id, texts, kind, mode, prio: prio ?? (kind === "query" ? 0 : 1) });
      } catch (e) {
        this.pending.delete(id);
        rej(e as Error);
      }
      this.watch();
    });
  }

  /** Zwalnia model masowy w wątku (po zaległości). */
  releaseBulk(): void {
    if (this.threads.masowy) this.send("masowy", { op: "release" });
  }

  /** Wyłączanie workera: odrzuca zlecenia w toku; wątki kończą się razem z procesem (process.exit). */
  dispose(): void {
    for (const role of ROLES) {
      const w = this.threads[role];
      if (w) this.reset(role, w, new Error("wątek embeddingów zamknięty"));
    }
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.queryCache.clear();
  }
}
