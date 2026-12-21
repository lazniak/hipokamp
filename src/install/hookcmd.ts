// Rozpoznanie komendy hooka hipokampa w cudzych plikach konfiguracji (Codex, Cursor, Gemini CLI).
import { resolve } from "node:path";

const fwd = (p: string) => p.replace(/\\/g, "/");
/** hook.ts tej kopii repo, z ukośnikami jak w komendach, które zapisuje instalator. */
export const OUR_HOOK = fwd(resolve(import.meta.dir, "..", "hooks", "hook.ts"));

/**
 * Komenda uruchamia hook hipokampa: wskazuje na hook.ts tej kopii repo (dowolna nazwa katalogu, np. checkout runnera CI
 * w `...\work\<id>\hostexecutor`) albo, dla wpisów z innej kopii, na `hook.ts` w ścieżce z „hipokamp”. Dawniej tylko
 * drugi warunek: z katalogu bez tej nazwy drugi install dublował hooki, a rollback ich nie zdejmował (T-67).
 */
export function isHipokampHookCmd(c: unknown): boolean {
  if (typeof c !== "string" || !/hook\.ts/.test(c)) return false;
  if (/hipokamp/i.test(c)) return true;
  const win = process.platform === "win32";
  const cmd = win ? fwd(c).toLowerCase() : fwd(c);
  const ours = win ? OUR_HOOK.toLowerCase() : OUR_HOOK;
  // ścieżka od początku argumentu (cudzysłów, apostrof, spacja albo początek komendy), nie końcówka dłuższej ścieżki
  for (let i = cmd.indexOf(ours); i >= 0; i = cmd.indexOf(ours, i + 1)) if (i === 0 || `"' `.includes(cmd[i - 1])) return true;
  return false;
}
