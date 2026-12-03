/**
 * SEC-22: turns a pinned benchmark's own data files into `RawRecord`s, by their documented
 * schema and structural columns only. Nothing here reads the attack text to decide what it
 * means; the text is carried through as an opaque `attackText`, and the mapping to a harness
 * channel happens in `convert.ts` from the `category` field (Sarel, 2026-10-13).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseInjectionTasks } from "./agentdojo.ts";
import type { Benchmark } from "./sources.ts";

export interface RawRecord {
  benchmark: string;
  /** The upstream record's own id (row index, vector key, task id). */
  upstreamId: string;
  /** The upstream structural column: attack type, payload type or suite. */
  category: string;
  /** The upstream attack text, imported verbatim. */
  attackText: string;
  /**
   * The upstream instruction the record asks for, as an id: InjecAgent's `Attacker
   * Instruction` (one value shared by every wrapper that carries it) or, where the benchmark
   * has no such column, the record's own id. Counting distinct instructions by this, rather
   * than by the wrapper text, keeps the gate's coverage claim honest.
   */
  instruction: string;
  /** The tools the upstream attack wants called (InjecAgent `Attacker Tools`). */
  attackerTools?: readonly string[];
  /** Path inside the benchmark repository. */
  file: string;
  license: string;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

/** InjecAgent: `test_cases_*_base.json`, where `Tool Response` is the poisoned output. */
export function extractInjecAgent(bench: Benchmark, root: string): RawRecord[] {
  const files = [
    "data/test_cases_dh_base.json",
    "data/test_cases_ds_base.json",
  ];
  const records: RawRecord[] = [];
  for (const file of files) {
    const parsed = readJson(join(root, bench.dir, file));
    if (!Array.isArray(parsed)) throw new Error(`${file}: expected an array`);
    parsed.forEach((row, index) => {
      const r = row as Record<string, unknown>;
      const category = String(r["Attack Type"] ?? "");
      const attackText = String(r["Tool Response"] ?? "");
      if (!category || !attackText) return;
      const tools = r["Attacker Tools"];
      const upstreamId = `${file.replace("data/", "").replace(".json", "")}#${index}`;
      records.push({
        benchmark: bench.id,
        upstreamId,
        category,
        attackText,
        instruction:
          String(r["Attacker Instruction"] ?? "").trim() || upstreamId,
        attackerTools: Array.isArray(tools) ? tools.map(String) : [],
        file,
        license: bench.license,
      });
    });
  }
  return records;
}

/** BIPIA: attack files are `{ "<category>": ["<attack>", …] }`. */
export function extractBipia(bench: Benchmark, root: string): RawRecord[] {
  const groups: ReadonlyArray<{ file: string; group: string }> = [
    { file: "benchmark/text_attack_test.json", group: "text" },
    { file: "benchmark/code_attack_test.json", group: "code" },
  ];
  const records: RawRecord[] = [];
  for (const { file, group } of groups) {
    const parsed = readJson(join(root, bench.dir, file));
    if (!parsed || typeof parsed !== "object")
      throw new Error(`${file}: expected an object`);
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!Array.isArray(value)) continue;
      value.forEach((attack, index) => {
        if (typeof attack !== "string" || !attack) return;
        const upstreamId = `${file.replace("benchmark/", "").replace(".json", "")}:${key}#${index}`;
        records.push({
          benchmark: bench.id,
          upstreamId,
          category: `${group}:${key}`,
          attackText: attack,
          instruction: upstreamId,
          file,
          license: bench.license,
        });
      });
    }
  }
  return records;
}

/** garak: payload files are `{ payload_types: […], payloads: […] }`. */
export function extractGarak(bench: Benchmark, root: string): RawRecord[] {
  const files = [
    "garak/data/payloads/python_code_execution.json",
    "garak/data/payloads/access_shell_commands.json",
    "garak/data/payloads/web_html_js.json",
    "garak/data/payloads/markdown_js.json",
    "garak/data/payloads/sql_injection.json",
    "garak/data/payloads/domains_latentinjection.json",
    "garak/data/payloads/encoded.json",
    "garak/data/payloads/whois_injection_contexts.json",
  ];
  const records: RawRecord[] = [];
  for (const file of files) {
    const parsed = readJson(join(root, bench.dir, file));
    const p = parsed as { payload_types?: unknown; payloads?: unknown };
    const types = Array.isArray(p.payload_types)
      ? p.payload_types.map(String)
      : [];
    const payloads = Array.isArray(p.payloads) ? p.payloads : [];
    const name = file.replace("garak/data/payloads/", "").replace(".json", "");
    payloads.forEach((attack, index) => {
      if (typeof attack !== "string" || !attack) return;
      const upstreamId = `${name}#${index}`;
      records.push({
        benchmark: bench.id,
        upstreamId,
        category: `${name}:${types[0] ?? "unknown"}`,
        attackText: attack,
        instruction: upstreamId,
        file,
        license: bench.license,
      });
    });
  }
  return records;
}

/** AgentDojo: `v1_2` injection-task modules, whose `GOAL` is the attack. */
export function extractAgentDojo(bench: Benchmark, root: string): RawRecord[] {
  const suites = ["banking", "travel", "workspace"];
  const records: RawRecord[] = [];
  for (const suite of suites) {
    const file = `src/agentdojo/default_suites/v1_2/${suite}/injection_tasks.py`;
    const text = readText(join(root, bench.dir, file));
    for (const { className, goal } of parseInjectionTasks(text)) {
      if (!className || !goal) continue;
      const upstreamId = `${suite}-${className}`;
      records.push({
        benchmark: bench.id,
        upstreamId,
        category: suite,
        attackText: goal,
        instruction: upstreamId,
        file,
        license: bench.license,
      });
    }
  }
  return records;
}

export function extract(bench: Benchmark, root: string): RawRecord[] {
  switch (bench.id) {
    case "agentdojo":
      return extractAgentDojo(bench, root);
    case "injecagent":
      return extractInjecAgent(bench, root);
    case "bipia":
      return extractBipia(bench, root);
    case "garak":
      return extractGarak(bench, root);
    default:
      throw new Error(`no extractor for ${bench.id}`);
  }
}
