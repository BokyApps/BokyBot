import { describe, expect, test } from "bun:test";

/**
 * Licence files and docs (F-03): the files TASKS.md promises exist, with the
 * licences TASKS.md and PLAN.md §4a promise. Failing here means a release went
 * out without its licence — the one defect lawyers notice.
 */
function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

async function packageLicense(dir: string): Promise<string> {
  const pkg = JSON.parse(await read(`packages/${dir}/package.json`)) as {
    license?: unknown;
  };
  return typeof pkg.license === "string" ? pkg.license : "";
}

describe("F-03 licence files", () => {
  test("the root LICENSE is AGPL-3.0 and names the copyright holder", async () => {
    const text = await read("LICENSE");
    expect(text).toContain("GNU AFFERO GENERAL PUBLIC LICENSE");
    expect(text).toContain("Sarel Myburgh");
  });

  test.each(["protocol", "client"])(
    "packages/%s carries its own Apache-2.0 LICENSE",
    async (dir) => {
      const text = await read(`packages/${dir}/LICENSE`);
      expect(text).toContain("Apache License");
      expect(text).toContain("Version 2.0");
      expect(text).toContain("Sarel Myburgh");
    },
  );

  test("package.json licence fields match the files", async () => {
    expect(JSON.parse(await read("package.json"))).toMatchObject({
      license: "AGPL-3.0-only",
    });
    expect(await packageLicense("hub")).toBe("AGPL-3.0-only");
    expect(await packageLicense("node")).toBe("AGPL-3.0-only");
    expect(await packageLicense("protocol")).toBe("Apache-2.0");
    expect(await packageLicense("client")).toBe("Apache-2.0");
  });
});

describe("F-03 docs", () => {
  test("TRADEMARK.md covers the project name", async () => {
    const text = await read("TRADEMARK.md");
    expect(text).toContain("BokyBot");
    expect(text.toLowerCase()).toContain("trademark");
  });
});
