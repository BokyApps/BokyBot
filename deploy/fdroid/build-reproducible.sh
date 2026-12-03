#!/bin/sh
# D-13: build the `foss` APK twice from source and prove the two are byte for
# byte identical, which is what lets F-Droid publish our developer-signed APK
# (threat T9.09, "mobile build tampering"). F-Droid runs this same comparison on
# its buildserver; running it here catches a non-deterministic build before it
# reaches them.
#
# Owed: U-21 (the Android app) and D-12 (the signed release APK) have not landed,
# so CI skips this script with a notice. It is written against the recipe in
# deploy/fdroid/dev.bokybot.app.yml and is not exercised yet (D-13 in TASKS.md lists what's owed).
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
APP_DIR="$ROOT/apps/mobile/android"
OUT="$ROOT/deploy/fdroid/.reproducible"

# Pinned so both builds see the same clock. F-Droid's buildserver sets its own;
# an explicit value keeps a local run honest too.
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}
export SOURCE_DATE_EPOCH

if [ ! -d "$APP_DIR" ]; then
  echo "fdroid-reproducible: $APP_DIR is absent (U-21 has not landed); nothing to build" >&2
  exit 1
fi

APK="$APP_DIR/app/build/outputs/apk/foss/release/app-foss-release-unsigned.apk"

# Each build is independent (D-13 review blocker): the web bundle, `cap sync` and
# Gradle all run again, and the APK is copied out before the next build starts.
# A Gradle task that is UP-TO-DATE leaves the previous APK in place, so the
# script deletes the expected output first and insists that the build creates it
# again. Otherwise a second build that does nothing would silently reproduce the
# first APK and report a match.
build_once() {
  target="$1"
  rm -rf "$target" "$ROOT/apps/mobile/dist" "$APK"
  mkdir -p "$target"
  # The web bundle and `cap sync` are part of the recipe's prebuild step, so a
  # reproducible APK starts with a reproducible web bundle. `bun.lock` and the
  # committed sources are therefore reproducible inputs: `--frozen-lockfile`
  # only proves the lockfile matches package.json, so both builds must run from
  # the same committed revision. The script never modifies them.
  # The commands below mirror the recipe's `prebuild` list in
  # deploy/fdroid/dev.bokybot.app.yml; if one side changes, change both.
  ( cd "$ROOT" && bun install --frozen-lockfile && bun run --filter @bokybot/mobile build )
  ( cd "$ROOT/apps/mobile" && npx cap sync android )
  # `--offline` is what F-Droid's buildserver does, but it needs a warm Gradle
  # dependency cache: run the Gradle build once without `--offline` first, then
  # run this script, or the first `build_once` fails on an unresolved dependency.
  # `clean` drops the previous native build so this one really compiles.
  ( cd "$APP_DIR" && ./gradlew --offline --no-daemon \
      -Porg.gradle.parallel=false -Porg.gradle.caching=false \
      clean assembleFossRelease )
  if [ ! -f "$APK" ]; then
    echo "fdroid-reproducible: this build produced no $APK; refusing to reuse an older one" >&2
    exit 1
  fi
  cp "$APK" "$target/app-foss-release.apk"
}

rm -rf "$OUT"
mkdir -p "$OUT"
build_once "$OUT/a"
build_once "$OUT/b"

if ! cmp -s "$OUT/a/app-foss-release.apk" "$OUT/b/app-foss-release.apk"; then
  echo "fdroid-reproducible: the two builds differ; the APK is not reproducible" >&2
  echo "  inspect with: diffoscope $OUT/a/app-foss-release.apk $OUT/b/app-foss-release.apk" >&2
  exit 1
fi
echo "fdroid-reproducible: the two foss builds are identical ($(wc -c < "$OUT/a/app-foss-release.apk") bytes)"
