import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.kotlin.android)
  alias(libs.plugins.kotlin.compose)
  alias(libs.plugins.kotlin.serialization)
  alias(libs.plugins.ksp)
}

android {
  namespace = "dev.bokybot.app"
  compileSdk = 36

  defaultConfig {
    applicationId = "dev.bokybot.app"
    minSdk = 26
    targetSdk = 36
    versionCode = 5
    versionName = "0.5.0"
  }

  // AA-04: `foss` and `play` differ only in push. `play` embeds the FOSS FCM distributor as
  // its default UnifiedPush distributor; `foss` ships none, and `guardFoss` fails the build if
  // a Google or FCM artifact leaks into its closure.
  flavorDimensions += "distribution"
  productFlavors {
    create("foss") { dimension = "distribution" }
    create("play") { dimension = "distribution" }
  }

  buildTypes {
    release {
      isMinifyEnabled = false
      proguardFiles(
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro",
      )
    }
  }

  buildFeatures {
    buildConfig = true
    compose = true
    aidl = true
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  testOptions {
    unitTests.isIncludeAndroidResources = false
  }
}

kotlin {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_17)
  }
}

dependencies {
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.appcompat)
  implementation(libs.androidx.activity.ktx)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.browser)
  implementation(libs.androidx.recyclerview)
  implementation(libs.material)

  implementation(platform(libs.androidx.compose.bom))
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.graphics)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.foundation)
  implementation(libs.androidx.compose.material3)
  implementation(libs.androidx.compose.material.icons.extended)
  implementation(libs.androidx.navigation.compose)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  implementation(libs.androidx.biometric)
  implementation(libs.androidx.room.runtime)
  implementation(libs.androidx.room.ktx)
  ksp(libs.androidx.room.compiler)

  implementation(libs.okhttp)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.serialization.json)
  implementation(libs.bouncycastle.bcprov)
  implementation(libs.coil.compose)
  implementation(libs.coil.network.okhttp)
  implementation(libs.commonmark)
  implementation(libs.commonmark.ext.gfm.strikethrough)
  implementation(libs.commonmark.ext.gfm.tables)

  debugImplementation(libs.androidx.compose.ui.tooling)

  // AA-04: one UnifiedPush instance per Hub. The connector generates this device's Web Push
  // keys and decrypts RFC 8291 messages; the FCM distributor is the play default only.
  implementation(libs.unifiedpush.connector)
  // Kotlin DSL cannot see the generated flavour configuration, so it goes through the name.
  "playImplementation"(libs.unifiedpush.embedded.fcm)

  // Device Access node capabilities (FOSS-only): SAF DocumentFile + Shizuku UID 2000 SDK.
  "fossImplementation"(libs.androidx.documentfile)
  "fossImplementation"(libs.shizuku.api)
  "fossImplementation"(libs.shizuku.provider)

  testImplementation(libs.junit)
  testImplementation(libs.org.json)
  testImplementation(libs.kotlinx.coroutines.test)
}

// AA-01: the `foss` build must resolve no Google/FCM artifact. The check runs over the
// resolved closure (so a transitive one counts too), using the guard U-21 wrote; see
// scripts/guard-foss.ts. `guardFoss` has no inputs of its own, so it always runs.
val guardFoss =
  tasks.register("guardFoss") {
    group = "verification"
    description = "Fails when the foss build resolves a Google or FCM artifact (AA-01)."
    doLast {
      val classpaths = listOf("fossDebugRuntimeClasspath", "fossReleaseRuntimeClasspath")
      val coordinates =
        classpaths
          .flatMap { name ->
            val graph = project.configurations.getByName(name).incoming.resolutionResult
            graph.allDependencies.forEach { dependency ->
              if (dependency is org.gradle.api.artifacts.result.UnresolvedDependencyResult) {
                throw GradleException("FOSS dependency resolution failed", dependency.failure)
              }
            }
            graph.allComponents.mapNotNull { component ->
              (component.id as? org.gradle.api.artifacts.component.ModuleComponentIdentifier)
                ?.toString()
            }
          }
          .distinct()
          .sorted()

      val manifest = layout.buildDirectory.file("foss-dependencies.json").get().asFile
      manifest.parentFile.mkdirs()
      val json =
        coordinates.joinToString(separator = ",", prefix = "[", postfix = "]") { value ->
          "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
        }
      manifest.writeText(json)

      // ProcessBuilder rather than Project.exec (deprecated for Gradle 9): the guard's list
      // of forbidden artifacts goes to stderr, and both streams must show up in the log.
      val process =
        ProcessBuilder("bun", "run", "scripts/guard-foss.ts", manifest.absolutePath)
          .directory(rootProject.projectDir)
          .redirectErrorStream(true)
          .start()
      val output = process.inputStream.bufferedReader().use { it.readText() }
      val exit = process.waitFor()
      if (output.isNotBlank()) logger.lifecycle(output.trimEnd())
      if (exit != 0) {
        throw GradleException("the FOSS guard refused the foss dependency closure")
      }
    }
  }

tasks.matching {
  it.name == "preFossDebugBuild" || it.name == "preFossReleaseBuild" || it.name == "check"
}.configureEach {
  dependsOn(guardFoss)
}
