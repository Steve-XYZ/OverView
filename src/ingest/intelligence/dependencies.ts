import { record, str, type Evidence } from "../../intelligence/evidence.ts";
import { opaque } from "../../intelligence/redaction.ts";
import type { Db } from "../../store/db.ts";
import { storeEvidence } from "../../store/intelligence.ts";
import { githubPages } from "./delivery.ts";

export async function collectDependencies(db: Db, repository: string, slug: string, read = githubPages): Promise<readonly string[]> {
  if (!/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(slug) || /\/(?:\.|\.\.)$/.test(slug)) return [];
  const at = Date.now();
  const snapshotId = (kind: string, id: string) => opaque(`${repository}:${at}:${kind}:${id}`);
  const common = { source: "github" as const, at, repository, url: null };
  const warnings: string[] = [];
  const latest = db.prepare(`SELECT json_extract(record, '$.text.snapshot') AS snapshot FROM intelligence_event
    WHERE source = 'github' AND kind = ? AND repository = ? AND at <= ? ORDER BY at DESC LIMIT 1`);
  try {
    const response = await read(`repos/${slug}/dependency-graph/sbom`);
    const graph = record(record(response[0]).sbom);
    if (!Array.isArray(graph.packages)) throw new Error("No package inventory");
    const snapshot = opaque(JSON.stringify([graph.packages, graph.relationships]));
    const names = new Map<string, string>();
    const events: Evidence[] = [];
    for (const value of graph.packages) {
      const pkg = record(value);
      const id = str(pkg.SPDXID);
      const name = str(pkg.name);
      if (!id || !name) continue;
      const version = str(pkg.versionInfo);
      names.set(id, name.slice(0, 200));
      events.push({ ...common, id: snapshotId("dependency", `${snapshot}:${id}`), kind: "dependency", label: name.slice(0, 512),
        text: { category: "spdx", ...(version ? { target: version.slice(0, 512) } : {}), outcome: "observed", snapshot }, numbers: {} });
    }
    for (const value of Array.isArray(graph.relationships) ? graph.relationships : []) {
      const edge = record(value);
      if (edge.relationshipType !== "DEPENDS_ON") continue;
      const from = names.get(String(edge.spdxElementId));
      const target = names.get(String(edge.relatedSpdxElement));
      if (!from || !target) continue;
      events.push({ ...common, id: snapshotId("edge", `${snapshot}:${edge.spdxElementId}:${edge.relatedSpdxElement}`),
        kind: "edge", label: "Package dependency", text: { from, target, category: "spdx", snapshot }, numbers: {} });
    }
    events.push({ ...common, id: snapshotId("dependencyScan", "complete"), kind: "dependencyScan",
      label: "GitHub SPDX dependency snapshot", text: { snapshot }, numbers: {} });
    storeEvidence(db, latest.get("dependencyScan", repository, at)?.snapshot === snapshot ? [] : events,
      [{ source: "github", kind: "dependency", repository, from: at, through: at, status: "complete" }]);
  } catch {
    warnings.push(`GitHub dependency inventory unavailable for ${slug}.`);
    storeEvidence(db, [], [{ source: "github", kind: "dependency", repository, from: null, through: at, status: "unavailable" }]);
  }
  try {
    const alerts = (await read(`repos/${slug}/dependabot/alerts?state=open&per_page=100`)).map(record);
    const snapshot = opaque(JSON.stringify(alerts));
    const events: Evidence[] = [];
    for (const alert of alerts) {
      const name = str(record(record(alert.dependency).package).name);
      const advisory = record(alert.security_advisory);
      const severity = str(advisory.severity);
      const id = str(advisory.ghsa_id);
      if (typeof alert.number !== "number" || !name || !id) continue;
      const href = str(alert.html_url);
      events.push({ ...common, id: snapshotId("vulnerability", `${snapshot}:${alert.number}`), kind: "vulnerability",
        url: href?.startsWith("https://github.com/") ? href : null, label: `${name} · ${id}`.slice(0, 512),
        text: { category: severity ?? "unknown", target: id, outcome: "open", snapshot }, numbers: {} });
    }
    events.push({ ...common, id: snapshotId("advisoryScan", "complete"), kind: "advisoryScan",
      label: "Dependabot open alert snapshot", text: { snapshot }, numbers: { count: events.length } });
    storeEvidence(db, latest.get("advisoryScan", repository, at)?.snapshot === snapshot ? [] : events,
      [{ source: "github", kind: "vulnerability", repository, from: at, through: at, status: "complete" }]);
  } catch {
    warnings.push(`GitHub Dependabot alerts unavailable for ${slug}. Check repository permissions and alert settings.`);
    storeEvidence(db, [], [{ source: "github", kind: "vulnerability", repository, from: null, through: at, status: "unavailable" }]);
  }
  return warnings;
}
