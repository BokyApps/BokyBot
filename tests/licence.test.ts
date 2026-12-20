import { describe, expect, test } from "bun:test";

/**
 * Licence files and docs (F-03): the files TASKS.md promises exist, with the
 * MIT licence across the repository. Failing here means a release went out
 * without its licence — the one defect lawyers notice.
 */
function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

async function manifestLicense(rel: string): Promise<string> {
  const pkg = JSON.parse(await read(rel)) as {
    license?: unknown;
  };
  return typeof pkg.license === "string" ? pkg.license : "";
}

describe("F-03 licence files", () => {
  test("the root LICENSE is MIT and names the copyright holder", async () => {
    const text = await read("LICENSE");
    expect(text).toContain("MIT License");
    expect(text).toContain("Permission is hereby granted, free of charge");
    expect(text).toContain("Sarel Myburgh");
  });

  test.each(["protocol", "client"])(
    "packages/%s carries the MIT LICENSE",
    async (dir) => {
      const text = await read(`packages/${dir}/LICENSE`);
      expect(text).toContain("MIT License");
      expect(text).toContain("Permission is hereby granted, free of charge");
      expect(text).toContain("Sarel Myburgh");
    },
  );

  test.each([
    "package.json",
    "packages/hub/package.json",
    "packages/node/package.json",
    "packages/ui/package.json",
    "packages/protocol/package.json",
    "packages/client/package.json",
    "apps/mobile/package.json",
    "apps/android/package.json",
    "apps/desktop/package.json",
  ])("%s declares MIT licence", async (rel) => {
    expect(await manifestLicense(rel)).toBe("MIT");
  });
});

describe("F-03 docs", () => {
  test("TRADEMARK.md covers the project name", async () => {
    const text = await read("TRADEMARK.md");
    expect(text).toContain("BokyBot");
    expect(text.toLowerCase()).toContain("trademark");
  });
});
