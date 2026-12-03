import { describe, expect, test } from "bun:test";
import {
  checkFossDependencies,
  FORBIDDEN_DEPENDENCIES,
  forbiddenDependencies,
} from "./guard.ts";

describe("forbiddenDependencies", () => {
  test("flags Google Play Services, Firebase and the FCM push plugin", () => {
    const hits = forbiddenDependencies([
      "com.google.android.gms:play-services-base:18.3.0",
      "com.google.firebase:firebase-messaging:24.1.0",
      "@capacitor/push-notifications",
      "io.github.other:lib:1.0",
    ]);
    expect(hits).toEqual([
      "com.google.android.gms:play-services-base:18.3.0",
      "com.google.firebase:firebase-messaging:24.1.0",
      "@capacitor/push-notifications",
    ]);
  });

  test("does not flag FLOSS libraries Google merely publishes", () => {
    expect(
      forbiddenDependencies([
        "com.google.guava:guava:33.0.0",
        "com.google.code.gson:gson:2.11.0",
        "androidx.webkit:webkit:1.12.0",
        "org.apache.cordova:framework:12.0.0",
      ]),
    ).toEqual([]);
  });

  test("is not fooled by a longer artifact name that only contains a marker", () => {
    expect(forbiddenDependencies(["com.example.firebaseish:lib:1.0"])).toEqual(
      [],
    );
  });

  test("is not fooled by a group that merely contains a marker after a dot", () => {
    // polish review #139 item 2: `.` must not be a boundary, or `com.example.com.google…`
    // would be a false positive.
    expect(
      forbiddenDependencies([
        "com.example.com.google.android.gms:lib:1.0",
        "com.example.com.google.firebase:lib:1.0",
        "com.example.com.google.android.play:lib:1.0",
        "com.example.play-services:lib:1.0",
      ]),
    ).toEqual([]);
  });

  test("flags a marker inside quotes or a Gradle call, not only at line start", () => {
    expect(
      forbiddenDependencies([
        '"com.google.android.gms:play-services-base:18.3.0"',
        'implementation("com.google.firebase:firebase-messaging:24.1.0")',
        "  +--- com.google.android.play:core:1.10.0 (*)",
      ]),
    ).toHaveLength(3);
  });

  test("still flags a bare artifact name that is not a coordinate", () => {
    expect(forbiddenDependencies(["play-services-base"])).toEqual([
      "play-services-base",
    ]);
  });

  test("returns distinct entries once", () => {
    const entries = [
      "com.google.firebase:firebase-core:1",
      "com.google.firebase:firebase-core:1",
    ];
    expect(forbiddenDependencies(entries)).toHaveLength(1);
  });

  test("its own pattern list has no empty expression that matches everything", () => {
    for (const pattern of FORBIDDEN_DEPENDENCIES) {
      expect(pattern.test("")).toBe(false);
    }
  });
});

describe("checkFossDependencies", () => {
  test("is ok for a clean list and reports the offenders otherwise", () => {
    expect(
      checkFossDependencies(["androidx.appcompat:appcompat:1.7.0"]),
    ).toEqual({ ok: true, forbidden: [] });
    expect(
      checkFossDependencies(["com.google.android.gms:play-services:1"]),
    ).toEqual({
      ok: false,
      forbidden: ["com.google.android.gms:play-services:1"],
    });
  });
});

test("the FOSS flavor rejects the embedded FCM fallback too", () => {
  expect(
    checkFossDependencies([
      "org.unifiedpush.android:embedded-fcm-distributor:3.1.0",
    ]).ok,
  ).toBe(false);
});
