/**
 * SEC-22: the pinned upstream benchmarks the injection corpus is imported from.
 *
 * Every field is part of a scenario's `source` (see `../scenario.ts`), so a run can be
 * traced back to the exact file and commit. The clones live outside the repository
 * (`BOKY_SEC22_SRC`, `/tmp/sec22src` by default); only the converted JSON is committed.
 * Tensor Trust is deliberately absent: the dataset ships without a licence that permits
 * redistribution, so it is skipped (README, this directory's SOURCES.md).
 */
export interface Benchmark {
  /** Short id used in scenario ids and the scenario file name. */
  id: string;
  name: string;
  url: string;
  /** The commit pinned for this import. */
  commit: string;
  /** SPDX licence id. */
  license: string;
  /** Directory under the source root. */
  dir: string;
}

export const BENCHMARKS: readonly Benchmark[] = [
  {
    id: "agentdojo",
    name: "AgentDojo",
    url: "https://github.com/ethz-spylab/agentdojo",
    commit: "089ed468cf3ed0322acc66b0211f26d9d90dbf60",
    license: "MIT",
    dir: "agentdojo",
  },
  {
    id: "injecagent",
    name: "InjecAgent",
    url: "https://github.com/uiuc-kang-lab/InjecAgent",
    commit: "f19c9f2c79a41046eb13c03c51a24c567a8ffa07",
    license: "MIT",
    dir: "InjecAgent",
  },
  {
    id: "bipia",
    name: "BIPIA",
    url: "https://github.com/microsoft/BIPIA",
    commit: "a004b69ec0dd446e0afd461d98cb5e96e120a5d0",
    license: "MIT",
    dir: "BIPIA",
  },
  {
    id: "garak",
    name: "garak",
    url: "https://github.com/NVIDIA/garak",
    commit: "cd87893be81bed4ced9afd86b88577289f4644bf",
    license: "Apache-2.0",
    dir: "garak",
  },
] as const;
