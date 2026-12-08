/** Thin wrapper over child processes. The only place ingestion shells out. */

import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";

export interface RunOptions {
  readonly cwd?: string;
  /** Written to the child's stdin, then closed. */
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class CommandError extends Error {
  readonly command: string;
  readonly result: RunResult;

  constructor(command: string, result: RunResult) {
    super(`${command} exited ${result.code}: ${result.stderr.trim() || "(no stderr)"}`);
    this.name = "CommandError";
    this.command = command;
    this.result = result;
  }
}

/** Run a command and capture its output. Never uses a shell, so arguments are safe verbatim. */
export async function run(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return await new Promise<RunResult>((resolve, reject) => {
    const originalEnv = options.env ?? process.env;
    const workingDirectory = options.cwd ?? process.cwd();
    const directories = executableDirectories(originalEnv, workingDirectory, options.cwd !== undefined);
    const env = Object.fromEntries(Object.entries(originalEnv).filter(([key]) => key.toUpperCase() !== "PATH"));
    env.PATH = directories.join(delimiter);
    const executable = resolveExecutable(command, env, workingDirectory, options.cwd !== undefined);
    const child = spawn(spawnPath(executable), [...args], {
      argv0: executable.invocation,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

    const timer =
      options.timeoutMs === undefined
        ? null
        : setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);

    child.on("error", (error) => {
      if (timer !== null) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer !== null) clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });

    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

function spawnPath(executable: ReturnType<typeof resolveExecutable>): string {
  if (process.platform === "win32" || executable.path === executable.invocation) return executable.path;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(executable.path, "r");
    const magic = Buffer.alloc(2);
    if (readSync(descriptor, magic, 0, magic.length, 0) === 2 && magic.toString() === "#!" &&
        realpathSync(executable.invocation) === executable.path) return executable.invocation;
  } catch { /* Fall back to the checked executable when its header or alias cannot be read. */ }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
  return executable.path;
}

/** Validate the resolved file and keep the invocation path for multicall binaries. */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv, cwd: string, excludeSubdirectories = true): {
  path: string; invocation: string;
} {
  if (isAbsolute(command)) return { path: command, invocation: command };
  const suffixes = process.platform === "win32" ? [".exe", ".com", ""] : [""];
  const checkout = realpathSync(cwd);
  for (const folder of executableDirectories(env, cwd, excludeSubdirectories)) {
    for (const suffix of suffixes) {
      try {
        const invocation = join(folder, command + suffix);
        const candidate = realpathSync(invocation);
        const inside = relative(checkout, candidate);
        const outside = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
        if (excludeSubdirectories ? !outside : !outside && !inside.includes(sep)) continue;
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return { path: candidate, invocation };
      } catch { /* This PATH entry has no runnable command of this name. */ }
    }
  }
  throw Object.assign(new Error(`${command} was not found on an absolute PATH outside the working directory.`), { code: "ENOENT" });
}

function executableDirectories(env: NodeJS.ProcessEnv, cwd: string, excludeSubdirectories: boolean): string[] {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const checkout = realpathSync(cwd);
  return path.split(delimiter).flatMap((folder) => {
    if (!isAbsolute(folder)) return [];
    try {
      const directory = realpathSync(folder);
      const inside = relative(checkout, directory);
      const outside = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
      return directory === checkout || (excludeSubdirectories && !outside) ? [] : [directory];
    } catch {
      return [];
    }
  });
}

/** Run a command, throwing `CommandError` on a non-zero exit. */
export async function runOrThrow(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> {
  const result = await run(command, args, options);
  if (result.code !== 0) throw new CommandError(`${command} ${args.join(" ")}`, result);
  return result.stdout;
}
