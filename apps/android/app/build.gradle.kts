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
    versionCode = 11
    versionName = "0.7.3"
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

  // AA-04: UnifiedPush connector + Apache-2.0 embedded FCM fallback distributor (no proprietary
  // Google blobs) complement the built-in persistent Hub connection.
  implementation(libs.unifiedpush.connector)
  implementation(libs.unifiedpush.embedded.fcm)

  // Device Access node capabilities (Levels 1–4): SAF DocumentFile + Shizuku UID 2000 SDK.
  implementation(libs.androidx.documentfile)
  implementation(libs.shizuku.api)
  implementation(libs.shizuku.provider)

  testImplementation(libs.junit)
  testImplementation(libs.org.json)
  testImplementation(libs.kotlinx.coroutines.test)
}

// AA-01: fails when the unified build resolves any proprietary Google or Firebase/FCM artifact
// (`scripts/guard-foss.ts`). Apache-2.0 `embedded-fcm-distributor` uses standard Android IPC
// without proprietary SDK blobs and is permitted.
val guardFoss =
  tasks.register("guardFoss") {
    group = "verification"
    description = "Fails when the app resolves a proprietary Google or Firebase artifact."
    doLast {
      val classpaths = listOf("debugRuntimeClasspath", "releaseRuntimeClasspath")
      val coordinates =
        classpaths
          .flatMap { name ->
            val graph = project.configurations.getByName(name).incoming.resolutionResult
            graph.allDependencies.forEach { dependency ->
              if (dependency is org.gradle.api.artifacts.result.UnresolvedDependencyResult) {
                throw GradleException("dependency resolution failed", dependency.failure)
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
        throw GradleException("the dependency guard refused the dependency closure")
      }
    }
  }

tasks.matching {
  it.name == "preDebugBuild" || it.name == "preReleaseBuild" || it.name == "check"
}.configureEach {
  dependsOn(guardFoss)
}
