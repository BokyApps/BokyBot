# F-Droid release (D-13)

This directory holds the inputs F-Droid needs to build and ship the BokyBot
Android client's **`foss`** flavour: the build recipe, the reproducibility
flags, and the script that proves the APK is reproducible. The app's store
listing text lives in the app's own `fastlane/metadata` tree.

## What is here

| Path | What it is |
|---|---|
| `dev.bokybot.app.yml` | The `fdroiddata` build recipe. F-Droid reads this from `gitlab.com/fdroiddata`, not from this repo; this copy is the reviewed source of truth we submit. |
| `reproducible.properties` | The Gradle properties the `foss` build must set for a byte-reproducible APK. |
| `build-reproducible.sh` | Builds the `foss` APK twice and byte-compares, the same comparison F-Droid runs. |
| `../../apps/mobile/fastlane/metadata/android/en-US/` | The store listing: title, short and full description, and per-version changelogs. |
| `../../scripts/fdroid-release.ts` | The check that holds all of the above to their constraints; CI runs it. |

## Why reproducible builds

F-Droid builds an app from source on its own buildserver. To ship *our*
developer-signed APK rather than its own unsigned build, it compares its build
with the APK we published byte for byte. If they match, it keeps our signature;
`allowedapksigningkeys` in the recipe pins that signature, so a swapped release
binary is refused. This is the mitigation for threat **T9.09** ("mobile build
tampering") and the app half of **INV-22** (code on a device is signed by the
project).

Reproducibility needs more than the two flags here — F-Droid sets
`SOURCE_DATE_EPOCH` and builds offline — but those are the parts the app must
get right. `build-reproducible.sh` runs the comparison locally so a
non-deterministic change is caught before F-Droid sees it.

## The `foss` flavour

U-21 builds two Android flavours: `foss` (UnifiedPush only) and `play`
(UnifiedPush plus the FOSS embedded FCM distributor). F-Droid builds `foss`,
which must contain no Google or proprietary libraries. The check refuses a
recipe that names one.

## Release checklist

1. U-21 lands the Android app under `apps/mobile/android` with a `foss` flavour.
2. D-12 cuts a release: a tag, the signed `foss` APK, and the release-key
   fingerprint.
3. Replace the `TBD_D12_*` placeholders in `dev.bokybot.app.yml` with the
   release tag and the signing-key fingerprint, and point `binaries` at the
   signed APK URL D-12 publishes.
4. Run `bun run scripts/fdroid-release.ts --check` until it is clean.
5. Run `bash deploy/fdroid/build-reproducible.sh` and confirm the two builds are
   identical.
6. Add a `changelogs/<versionCode>.txt` for the version.
7. Open the `fdroiddata` merge request (X-08).

## Draft status

D-13 is a draft. U-21 and D-12 have not landed, so steps 1–2 cannot run and
steps 3 and 5 are written but unexercised. `dev.bokybot.app.yml`'s `commit` and
`allowedapksigningkeys` are `TBD_D12_*` placeholders; the check reports the
signing-key one as a warning, and both must be gone before the merge request.
The `binaries` URL is written but points at the v0.1.0 release D-12 has not cut
yet, so it too must be confirmed before the merge request. D-13 in `TASKS.md`
at the repository root has the full list.
