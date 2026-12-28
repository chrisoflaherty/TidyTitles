import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { RenameError } from "./errors";

// Windows exFAT can acknowledge a case change without updating the directory.
// File.Move's two-argument overload refuses occupied names on both legs and
// during rollback. Keep the paths out of the script, including any quotes,
// dollar signs or backticks in the filename.
const changeCase = `
$ErrorActionPreference = 'Stop'
[IO.File]::Move($env:TT_SOURCE, $env:TT_RECOVERY)
try {
  [IO.File]::Move($env:TT_RECOVERY, $env:TT_DESTINATION)
} catch {
  [IO.File]::Move($env:TT_RECOVERY, $env:TT_SOURCE)
  throw
}
`;

/** Retry a silent no-op only. The caller has verified both paths name one entry. */
export async function verifyWindowsCaseRename(source: string, destination: string): Promise<void> {
  const folder = path.dirname(source);
  const wanted = path.basename(destination);
  const hasSpelling = async () => (await readdir(folder)).includes(wanted);
  if (await hasSpelling()) return;

  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root) throw new RenameError("Windows did not change the filename and SystemRoot is unavailable");
  const powershell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const recovery = path.resolve(folder, `TidyTitles-recovery-${randomUUID()}${path.extname(source)}`);
  try {
    await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", changeCase], {
      windowsHide: true,
      timeout: 30_000,
      env: {
        ...process.env,
        TT_SOURCE: path.resolve(source),
        TT_RECOVERY: recovery,
        TT_DESTINATION: path.resolve(folder, wanted),
      },
    });
  } catch (error) {
    const detail = existsSync(recovery) ? ` Check the original at ${recovery}` : "";
    throw new RenameError(`Windows could not change the case of ${source}.${detail}`, { cause: error });
  }
  if (!(await hasSpelling())) throw new RenameError(`Windows did not apply the filename ${wanted}`);
}
