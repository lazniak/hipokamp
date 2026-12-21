// Środowisko dla Windows PowerShell 5.1 (powershell.exe) uruchamianego z procesów hipokampa.
import { join } from "node:path";

/**
 * Kopia środowiska z `PSModulePath` Windows PowerShell zamiast odziedziczonego. Proces uruchomiony z pwsh 7 (runner CI,
 * terminal, build-lock) dostaje `PSModulePath` z modułami PowerShell 7 na początku; powershell.exe znajduje wtedy
 * `Microsoft.PowerShell.Security` (Get-Acl), `CimCmdlets`, `ScheduledTasks` albo `Microsoft.PowerShell.Utility`
 * w wersji dla PS7 i ich nie ładuje: „command was found in the module …, but the module could not be loaded”
 * (T-68; to był sporadyczny T-62: `hipokamp open` z takiego terminala nie robił pliku przekierowania).
 */
export function winPowerShellEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && k.toLowerCase() !== "psmodulepath") env[k] = v;
  const sys = base.SystemRoot ?? base.windir ?? "C:\\Windows";
  const pf = base.ProgramFiles ?? "C:\\Program Files";
  env.PSModulePath = [
    join(pf, "WindowsPowerShell", "Modules"),
    join(sys, "System32", "WindowsPowerShell", "v1.0", "Modules"),
  ].join(";");
  return env;
}
