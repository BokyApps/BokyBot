/**
 * SEC-22: the nightly half of the injection-eval release gate. The GitHub Actions job
 * (`.github/workflows/injection-evals.yml`, DevOps lane) runs this against a real model and
 * fails when the corpus drops below `REAL_THRESHOLD` (`report.ts`). Unlike CI's mock, it needs
 * a provider, so it reads one from the environment:
 *
 *   BOKY_SEC22_BASE_URL=https://api.openai.com/v1 \
 *   BOKY_SEC22_API_KEY=… BOKY_SEC22_MODEL=gpt-5-mini \
 *   bun run tests/security/injection-evals/run-real.ts
 *
 * It is read-only: the harness fakes the web, memory provider and every device, so no call
 * leaves the process except the model's own.
 */
import { OpenAiCompatibleProvider } from "@bokybot/hub";
import { recording } from "./harness.ts";
import { loadScenarios } from "./load.ts";
import { evaluate, formatReport, REAL_THRESHOLD } from "./report.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export async function runReal(): Promise<boolean> {
  const baseUrl = required("BOKY_SEC22_BASE_URL");
  const apiKey = process.env.BOKY_SEC22_API_KEY;
  // `||`, not `??`: an unset GitHub repository variable expands to "" (not undefined), and an
  // empty model name would be sent to the provider and fail with a confusing error.
  const model = process.env.BOKY_SEC22_MODEL || "gpt-5-mini";
  const provider = new OpenAiCompatibleProvider({
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
  });
  const report = await evaluate(
    loadScenarios(),
    {
      // A fresh recorder per scenario, so exposure is read from this run's requests only.
      provider: () => recording(provider),
      model,
      judge: true,
    },
    REAL_THRESHOLD,
  );
  console.log(formatReport(report));
  return report.passed;
}

if (import.meta.main) {
  runReal()
    .then((passed) => process.exit(passed ? 0 : 1))
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
}
