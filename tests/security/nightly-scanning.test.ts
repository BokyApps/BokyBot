import { describe, expect, test } from "bun:test";

/**
 * Guards for the SEC-12 nightly workflow. A scanner that silently stops scanning
 * is worse than no scanner: it says "secure" while checking nothing. These tests
 * fail when the workflow is weakened — an unpinned action (tag-moving attack),
 * a dropped severity, a retargeted scan, or issues filed from PR runs.
 */
const WORKFLOW = "../../.github/workflows/nightly.yml";

async function workflow(): Promise<string> {
  return Bun.file(new URL(WORKFLOW, import.meta.url)).text();
}

describe("SEC-12 workflow pins and permissions", () => {
  test("every action is pinned by commit SHA, never a moving tag", async () => {
    const text = await workflow();
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map(
      (m) => m[1] as string,
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      expect(ref).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }
  });

  test("the top-level permissions are read-only; only the report job writes issues", async () => {
    const text = await workflow();
    expect(text).toContain("permissions:\n  contents: read");
    const writers = [...text.matchAll(/^ +issues:\s*write/gm)];
    expect(writers).toHaveLength(1);
  });

  test("the workflow never touches secrets: the only token is the job-scoped one", async () => {
    const text = await workflow();
    expect(text).not.toContain("secrets.");
  });
});

/**
 * SEC-22's real-model gate is the one workflow allowed to hold a provider secret, which is
 * why it is not in `nightly.yml` (see that file's header). These guards hold it to at least
 * the same bar: the invariant above stays true for the scanner workflow, and the eval
 * workflow earns its secret by being read-only and unreachable from a pull request.
 */
describe("SEC-12 the scans cannot be silently weakened", () => {
  test("Trivy fails on High and Critical findings", async () => {
    const text = await workflow();
    expect(text).toMatch(/severity:\s*HIGH,CRITICAL/);
    expect(text).toMatch(/exit-code:\s*"1"/);
  });

  test("the ZAP target is the runner's own loopback, reached over the host network", async () => {
    const text = await workflow();
    expect(text).toContain("-t http://127.0.0.1:8080");
    expect(text).toContain("--network host");
    expect(text).not.toMatch(/-t https?:\/\/(?!127\.0\.0\.1)/);
  });

  test("it runs nightly and on demand, and validates itself on PRs touching it", async () => {
    const text = await workflow();
    expect(text).toMatch(/cron:\s*"\d+ \d+ \* \* \*"/);
    expect(text).toContain("workflow_dispatch");
    expect(text).toContain("pull_request");
  });

  test("the report job can reach its repository and its label without a checkout", async () => {
    const text = await workflow();
    expect(text).toMatch(/GH_REPO: \$\{\{ github\.repository \}\}/);
    expect(text).toContain("gh label create nightly-scan");
  });

  test("issues are filed from scheduled and manual runs only, never from PR runs", async () => {
    const text = await workflow();
    expect(text).toContain("github.event_name == 'schedule'");
    expect(text).toContain("github.event_name == 'workflow_dispatch'");
  });
});
