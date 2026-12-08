import type { Analytics } from "./analytics.ts";
import { record } from "./evidence.ts";

export async function askLocalModel(model: string, question: string, data: Analytics, request = fetch): Promise<string> {
  if (/(?:[:-]cloud)(?:$|[:/-])/i.test(model)) throw new Error("Choose a locally installed Ollama model.");
  const metadata = await request("http://127.0.0.1:11434/api/show", {
    method: "POST", headers: { "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ model }),
  });
  if (!metadata.ok) throw new Error("The local Ollama model is unavailable.");
  const details = record(await metadata.json());
  if (details.remote_host || details.remote_model) throw new Error("Cloud-backed Ollama models are unavailable for workspace analysis.");
  const metrics = data.catalog.map((metric) => ({
    id: metric.id, definition: metric.definition, unit: metric.unit, evidence: metric.evidence, ...data.values[metric.id],
    histogram: undefined,
  }));
  const response = await request("http://127.0.0.1:11434/api/chat", {
    method: "POST", headers: { "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({ model, stream: false, options: { temperature: 0.1 }, messages: [
      { role: "system", content: "You are an engineering data analyst. Use only the aggregate metrics provided. Cite metric IDs for factual statements. Explain missing evidence and sample size. Avoid treating activity as productivity or correlation as causation." },
      { role: "user", content: JSON.stringify({ question, from: data.window.startDayKey, to: data.window.endDayKey, metrics }) },
    ] }),
  });
  if (!response.ok) throw new Error("The local model returned an error. Confirm Ollama is running and the model is installed.");
  const result = record(await response.json());
  const content = record(result.message).content;
  if (typeof content !== "string" || !content.trim()) throw new Error("The local model returned an empty response.");
  return content.slice(0, 12_000);
}
