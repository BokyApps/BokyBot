import { z } from "zod";

// Before any schema exists: zod probes `new Function` once to pick a fast path, and under the
// Hub's CSP (no 'unsafe-eval', SEC-11) that probe is refused and reported as a violation on
// every load. Schemas capture the setting when they are built, so the app loads only after it.
z.config({ jitless: true });

void import("./boot");
