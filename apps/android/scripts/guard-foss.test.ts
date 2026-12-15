import { describe, expect, test } from "bun:test";
import { checkFossDependencies } from "./guard.ts";
import { ManifestError, parseDependencyFile } from "./guard-foss.ts";

describe("parseDependencyFile", () => {
  test("reads a JSON array of coordinates", () => {
    expect(parseDependencyFile('["a:1", "b:2"]')).toEqual(["a:1", "b:2"]);
  });

  test("reads a JSON object with a dependencies or artifacts key", () => {
    expect(parseDependencyFile('{"dependencies":["a:1"]}')).toEqual(["a:1"]);
    expect(parseDependencyFile('{"artifacts":["b:2"]}')).toEqual(["b:2"]);
  });

  test("reads a plain newline-separated list", () => {
    expect(parseDependencyFile("a:1\nb:2\n")).toEqual(["a:1", "b:2"]);
  });

  test("an empty manifest is refused, not read as a clean build", () => {
    expect(() => parseDependencyFile("   \n")).toThrow(ManifestError);
  });

  test("refuses a dependency map, so @capacitor/push-notifications cannot pass as an empty closure", () => {
    // Regression (U-21 review blocker): this used to parse to [], and the guard reported ok.
    const manifest =
      '{"dependencies": {"@capacitor/push-notifications": "6.0.0"}}';
    expect(() => parseDependencyFile(manifest)).toThrow(ManifestError);
  });

  test("refuses an object with no supported key rather than reading it as empty", () => {
    expect(() => parseDependencyFile('{"packages": ["a:1"]}')).toThrow(
      ManifestError,
    );
  });

  test("reads both keys when both are present, so neither can hide an entry", () => {
    expect(
      parseDependencyFile(
        '{"dependencies":["a:1"],"artifacts":["com.google.android.gms:x:1"]}',
      ),
    ).toEqual(["a:1", "com.google.android.gms:x:1"]);
  });

  test("refuses a non-array dependencies or artifacts field", () => {
    expect(() => parseDependencyFile('{"dependencies": "a:1"}')).toThrow(
      ManifestError,
    );
    expect(() => parseDependencyFile('{"artifacts": {"a": 1}}')).toThrow(
      ManifestError,
    );
  });

  test("refuses a non-string entry instead of dropping it", () => {
    expect(() =>
      parseDependencyFile('["a:1", {"artifact": "com.google.firebase:x"}]'),
    ).toThrow(ManifestError);
    expect(() => parseDependencyFile('{"dependencies": [1]}')).toThrow(
      ManifestError,
    );
  });

  test("a quoted coordinate is still caught, not hidden by the quotes", () => {
    const entries = parseDependencyFile(
      '"com.google.android.gms:play-services-base:18.3.0"',
    );
    expect(checkFossDependencies(entries).ok).toBe(false);
  });

  test("a Gradle-style line that wraps the coordinate is still caught", () => {
    const entries = parseDependencyFile(
      'implementation("com.google.firebase:firebase-messaging:24.1.0")',
    );
    expect(checkFossDependencies(entries).ok).toBe(false);
  });

  test("the CLI refuses the push-plugin map end to end (regression: U-21 review blocker)", () => {
    const manifest =
      '{"dependencies": {"@capacitor/push-notifications": "6.0.0"}}';
    let refused = false;
    try {
      checkFossDependencies(parseDependencyFile(manifest));
    } catch (err) {
      refused = err instanceof ManifestError;
    }
    expect(refused).toBe(true);
  });

  test("a manifest that looks like JSON but does not parse is refused, not read as empty", () => {
    expect(() => parseDependencyFile('{"dependencies": [')).toThrow(
      ManifestError,
    );
    expect(() => parseDependencyFile("[not json")).toThrow(ManifestError);
  });
});

test("empty JSON closures and blank coordinates fail instead of passing the native guard", () => {
  for (const manifest of [
    "[]",
    '{"dependencies":[]}',
    '{"artifacts":[],"dependencies":[]}',
    '[" "]',
  ]) {
    expect(() => parseDependencyFile(manifest)).toThrow(ManifestError);
  }
});

test("permits Apache-2.0 embedded-fcm-distributor while continuing to reject proprietary Google/Firebase deps", () => {
  expect(
    checkFossDependencies([
      "org.unifiedpush.android:connector:3.3.5",
      "org.unifiedpush.android:embedded-fcm-distributor:3.1.0",
    ]),
  ).toEqual({ ok: true, forbidden: [] });

  expect(
    checkFossDependencies([
      "org.unifiedpush.android:embedded-fcm-distributor:3.1.0",
      "com.google.firebase:firebase-messaging:24.1.0",
      "com.google.android.gms:play-services-base:18.3.0",
    ]),
  ).toEqual({
    ok: false,
    forbidden: [
      "com.google.firebase:firebase-messaging:24.1.0",
      "com.google.android.gms:play-services-base:18.3.0",
    ],
  });
});
