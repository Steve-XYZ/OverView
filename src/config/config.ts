import { isProject, type Project } from "../intelligence/evidence.ts";
/**
 * Configuration: which repositories to look at, who "I" am, and what counts as noise.
 *
 * Plain JSON on disk, validated on load. No schema library — the surface is small
 * enough that hand-written checks give better messages than a generic validator.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";

export interface RepoConfig {
  readonly alias?: string;
  readonly codebase?: boolean;
  /** Absolute path to a local checkout. */
  readonly path: string;
  /** `owner/name`. Auto-detected from the `origin` remote when omitted. */
  readonly githubRepo?: string;
  /** Branch to treat as shipped history. Auto-detected when omitted. */
  readonly defaultBranch?: string;
  /** Detail allowed in the hosted mirror. Metrics and stable identifiers are always retained. */
  readonly hostedDetail?: "detailed" | "redacted";
}

export interface IntelligenceConfig {
  readonly localModel?: string;
  readonly delivery?: boolean;
  readonly projects?: readonly Project[];
  readonly agents?: Partial<Readonly<Record<"codex" | "claude" | "opencode" | "t3" | "gemini", string | true>>>;
  readonly publish?: readonly ("delivery" | "projects" | "agents" | "codebase")[];
  readonly tariffs?: Readonly<Record<string, { input: number; output: number; cached?: number }>>;
}

export interface OverviewConfig {
  readonly intelligence?: IntelligenceConfig;
  readonly identity: {
    readonly githubLogin: string | null;
    readonly gitEmails: readonly string[];
  };
  readonly repositories: readonly RepoConfig[];
  readonly sync: {
    /** How far back to retain and ingest commits, based on author date. */
    readonly sinceDays: number;
    /** Run `git fetch --quiet` before walking history. Off by default: it touches the network. */
    readonly fetchBeforeSync: boolean;
  };
  /** Globs whose line changes are tallied separately instead of counted as authored work. */
  readonly excludePaths: readonly string[];
  /** SQLite file. Relative paths resolve against the config file's directory. */
  readonly database: string;
  readonly server: { readonly port: number; readonly host: string };
  readonly publish: {
    /** Hosted `/api/publish` endpoint. The bearer token is always read from the environment. */
    readonly endpoint: string | null;
    /** Remove Linear titles and URLs from every hosted summary. */
    readonly redactLinearDetails: boolean;
  };
}

export const DEFAULT_EXCLUDE_PATHS = [
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/npm-shrinkwrap.json",
  "**/Cargo.lock",
  "**/go.sum",
  "**/poetry.lock",
  "**/Gemfile.lock",
  "**/composer.lock",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.snap",
  "**/dist/**",
  "**/build/**",
  "**/vendor/**",
  "**/node_modules/**",
  "**/*.generated.*",
  "**/*_pb2.py",
  "**/*.pb.go",
] as const;

export const CONFIG_FILENAME = "overview.config.json";

export function defaultConfig(): OverviewConfig {
  return {
    identity: { githubLogin: null, gitEmails: [] },
    repositories: [],
    sync: { sinceDays: 180, fetchBeforeSync: false },
    excludePaths: [...DEFAULT_EXCLUDE_PATHS],
    database: ".overview/overview.db",
    server: { port: 4317, host: "127.0.0.1" },
    publish: { endpoint: null, redactLinearDetails: false },
  };
}

export interface LoadedConfig {
  readonly config: OverviewConfig;
  /** Absolute path of the file it came from. */
  readonly configPath: string;
  /** Absolute path of the SQLite file. */
  readonly databasePath: string;
}

/** Search cwd and its ancestors for a config file, then fall back to `~/.overview`. */
export function findConfigPath(startDir: string = process.cwd()): string {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = resolve(dir, CONFIG_FILENAME);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(homedir(), ".overview", CONFIG_FILENAME);
}

export async function loadConfig(explicitPath?: string): Promise<LoadedConfig> {
  const configPath = explicitPath === undefined ? findConfigPath() : resolve(explicitPath);
  if (!existsSync(configPath)) {
    throw new ConfigError(
      `No config at ${configPath}. Run \`overview init\` to create one.`,
    );
  }
  const raw: unknown = JSON.parse(await readFile(configPath, "utf8"));
  const config = validateConfig(raw, configPath);
  return { config, configPath, databasePath: resolveFromConfig(configPath, config.database) };
}

export async function saveConfig(configPath: string, config: OverviewConfig): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export function resolveFromConfig(configPath: string, target: string): string {
  return isAbsolute(target) ? target : resolve(dirname(configPath), target);
}

export class ConfigError extends Error {}

function validateConfig(raw: unknown, source: string): OverviewConfig {
  if (!isRecord(raw)) throw new ConfigError(`${source}: top level must be an object.`);
  const base = defaultConfig();

  const identityRaw = isRecord(raw["identity"]) ? raw["identity"] : {};
  const githubLogin = optionalString(
    identityRaw["githubLogin"],
    `${source}: identity.githubLogin`,
  )?.toLowerCase() ?? null;
  const gitEmails = [
    ...new Set(
      stringArray(identityRaw["gitEmails"], `${source}: identity.gitEmails`)
        .map((email) => email.trim().toLowerCase())
        .filter((email) => email.length > 0),
    ),
  ];

  const repositoriesRaw = raw["repositories"];
  if (repositoriesRaw !== undefined && !Array.isArray(repositoriesRaw)) {
    throw new ConfigError(`${source}: repositories must be an array.`);
  }
  const repositories = (repositoriesRaw ?? []).map((entry, index) =>
    validateRepo(entry, `${source}: repositories[${index}]`, source),
  );

  const aliases = repositories.flatMap((repo) => repo.alias === undefined ? [] : [repo.alias]);
  if (new Set(aliases).size !== aliases.length) throw new ConfigError(`${source}: repository aliases must be unique.`);

  const syncRaw = isRecord(raw["sync"]) ? raw["sync"] : {};
  const sinceDays = positiveInt(
    syncRaw["sinceDays"] ?? base.sync.sinceDays,
    `${source}: sync.sinceDays`,
  );
  const fetchBeforeSync = Boolean(syncRaw["fetchBeforeSync"] ?? base.sync.fetchBeforeSync);

  const serverRaw = isRecord(raw["server"]) ? raw["server"] : {};
  const publishRaw = isRecord(raw["publish"]) ? raw["publish"] : {};

  return {
    ...(raw["intelligence"] === undefined ? {} : { intelligence: validateIntelligence(raw["intelligence"], source) }),
    identity: { githubLogin, gitEmails },
    repositories,
    sync: { sinceDays, fetchBeforeSync },
    excludePaths:
      raw["excludePaths"] === undefined
        ? base.excludePaths
        : stringArray(raw["excludePaths"], `${source}: excludePaths`),
    database: optionalString(raw["database"], `${source}: database`) ?? base.database,
    server: {
      port: positiveInt(serverRaw["port"] ?? base.server.port, `${source}: server.port`),
      host: optionalString(serverRaw["host"], `${source}: server.host`) ?? base.server.host,
    },
    publish: {
      endpoint: optionalString(publishRaw["endpoint"], `${source}: publish.endpoint`),
      redactLinearDetails: Boolean(
        publishRaw["redactLinearDetails"] ?? base.publish.redactLinearDetails,
      ),
    },
  };
}

function validateRepo(entry: unknown, label: string, source: string): RepoConfig {
  if (!isRecord(entry)) throw new ConfigError(`${label} must be an object.`);
  const path = optionalString(entry["path"], `${label}.path`);
  if (path === null || path.length === 0) throw new ConfigError(`${label}.path is required.`);
  const githubRepo = optionalString(entry["githubRepo"], `${label}.githubRepo`);
  if (githubRepo !== null && !/^[^/\s]+\/[^/\s]+$/.test(githubRepo)) {
    throw new ConfigError(`${label}.githubRepo must look like "owner/name", got ${githubRepo}.`);
  }
  const alias = optionalString(entry["alias"], `${label}.alias`);
  if (alias !== null && !/^[a-z\d][a-z\d-]{0,79}$/.test(alias)) {
    throw new ConfigError(`${label}.alias must be a lowercase slug.`);
  }
  if (entry["codebase"] !== undefined && typeof entry["codebase"] !== "boolean") {
    throw new ConfigError(`${label}.codebase must be a boolean.`);
  }
  const defaultBranch = optionalString(entry["defaultBranch"], `${label}.defaultBranch`);
  const hostedDetail = optionalString(entry["hostedDetail"], `${label}.hostedDetail`);
  if (hostedDetail !== null && hostedDetail !== "detailed" && hostedDetail !== "redacted") {
    throw new ConfigError(`${label}.hostedDetail must be "detailed" or "redacted".`);
  }
  return {
    path: resolveFromConfig(source, expandHome(path)),
    ...(alias === null ? {} : { alias }),
    ...(entry["codebase"] === true ? { codebase: true } : {}),
    ...(githubRepo === null ? {} : { githubRepo }),
    ...(defaultBranch === null ? {} : { defaultBranch }),
    ...(hostedDetail === null ? {} : { hostedDetail }),
  };
}

export function expandHome(target: string): string {
  return target === "~" || target.startsWith("~/")
    ? resolve(homedir(), target.slice(2))
    : target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ConfigError(`${label} must be a string.`);
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ConfigError(`${label} must be an array of strings.`);
  }
  return value as string[];
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${label} must be a positive integer.`);
  }
  return value;
}

function validateIntelligence(value: unknown, source: string): IntelligenceConfig {
  if (!isRecord(value)) throw new ConfigError(`${source}: intelligence must be an object.`);
  const { projects, agents, publish, delivery, tariffs, localModel } = value;
  if (localModel !== undefined && (typeof localModel !== "string" || !/^[a-zA-Z0-9._:/-]{1,100}$/.test(localModel))) {
    throw new ConfigError("intelligence.localModel must be a local Ollama model tag.");
  }
  if (delivery !== undefined && typeof delivery !== "boolean") throw new ConfigError("intelligence.delivery must be a boolean.");
  if (projects !== undefined && (!Array.isArray(projects) || !projects.every(isProject) ||
    new Set(projects.map((project) => project.id)).size !== projects.length)) {
    throw new ConfigError("intelligence.projects must contain valid projects with unique IDs.");
  }
  if (agents !== undefined && (!isRecord(agents) || Object.entries(agents).some(([key, entry]) =>
    !["codex", "claude", "opencode", "t3", "gemini"].includes(key) || (entry !== true && (typeof entry !== "string" || !entry.trim()))))) {
    throw new ConfigError("intelligence.agents accepts true or a local path for codex, claude, opencode, t3 and gemini.");
  }
  if (publish !== undefined && (!Array.isArray(publish) || publish.some((key) =>
    !["delivery", "projects", "agents", "codebase"].includes(String(key))))) {
    throw new ConfigError("intelligence.publish accepts delivery, projects, agents and codebase.");
  }
  if (tariffs !== undefined && (!isRecord(tariffs) || Object.values(tariffs).some((rate) =>
    !isRecord(rate) || [rate.input, rate.output, rate.cached ?? 0].some(
      (amount) => typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)))) {
    throw new ConfigError("intelligence.tariffs must contain nonnegative input and output USD per million tokens.");
  }
  return {
    ...(localModel === undefined ? {} : { localModel }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(projects === undefined ? {} : { projects: (projects as Project[]).map((project) => ({
      ...project,
      repositories: project.repositories.map((key) => key.startsWith("path:")
        ? `path:${resolveFromConfig(source, expandHome(key.slice(5)))}` : key.toLowerCase()),
    })) }),
    ...(agents === undefined ? {} : { agents: Object.fromEntries(Object.entries(agents).map(([key, entry]) =>
      [key, entry === true ? true : resolveFromConfig(source, expandHome(String(entry)))])) }),
    ...(publish === undefined ? {} : { publish: publish as NonNullable<IntelligenceConfig["publish"]> }),
    ...(tariffs === undefined ? {} : { tariffs: tariffs as NonNullable<IntelligenceConfig["tariffs"]> }),
  };
}
