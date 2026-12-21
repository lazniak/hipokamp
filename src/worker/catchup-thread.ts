// Nadrabianie w osobnym wątku workera (Bun Worker, nie proces), z własnym połączeniem do bazy. Przebieg to głównie
// I/O (stat każdego transkryptu, okna transkryptów, odciski zmienionych plików): na zimnym dysku po starcie workera
// sekundy, których na wątku workera nie da się pociąć. Wątek żyje między przebiegami (catchUpInThread), a połączenie
// jest otwierane na przebieg i zamykane przed odpowiedzią: między przebiegami wątek nie trzyma bazy ani WAL.
import { refreshConfig } from "../config.ts";
import { openDb } from "../db/db.ts";
import { Repo } from "../db/repo.ts";
import { initLog } from "../log.ts";
import { type CatchUpOpts, catchUp } from "./catchup.ts";

declare const self: Worker;

initLog("worker");

self.onmessage = (e: MessageEvent<{ id: number; dbPath: string; opts: CatchUpOpts }>) => {
  const { id } = e.data;
  let msg: Record<string, unknown>;
  try {
    // zmiana privateTools czy excludeProjects w config.json obowiązuje od następnego przebiegu, bez restartu workera
    refreshConfig();
    const db = openDb({ path: e.data.dbPath });
    try {
      msg = { id, ok: true, ...catchUp(new Repo(db), e.data.opts) };
    } finally {
      db.close();
    }
  } catch (err) {
    msg = { id, ok: false, error: String((err as Error)?.message ?? err) };
  }
  self.postMessage(msg);
};
