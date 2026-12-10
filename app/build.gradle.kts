import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// ---------------------------------------------------------------------------------------------
// Version: the GitHub workflow passes -PversionName=1.2.3 -PversionCode=<run number>.
// Locally the file VERSION and code 1 are used.
// ---------------------------------------------------------------------------------------------
val appVersionName: String = (findProperty("versionName") as String?)
    ?: rootProject.file("VERSION").takeIf { it.exists() }?.readText()?.trim()
    ?: "1.0.0"
val appVersionCode: Int = (findProperty("versionCode") as String?)?.toIntOrNull() ?: 1

// ---------------------------------------------------------------------------------------------
// Signing: the release key is read from environment variables (set by the workflow from GitHub
// Secrets) or from a local, git-ignored keystore.properties file. See README.
// ---------------------------------------------------------------------------------------------
val localProps = Properties().apply {
    rootProject.file("keystore.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}
fun signingValue(env: String, key: String): String? =
    System.getenv(env)?.takeIf { it.isNotBlank() } ?: localProps.getProperty(key)?.takeIf { it.isNotBlank() }

val ksFile = signingValue("NF_KEYSTORE_FILE", "storeFile")
val ksPass = signingValue("NF_KEYSTORE_PASSWORD", "storePassword")
val ksAlias = signingValue("NF_KEY_ALIAS", "keyAlias")
val ksKeyPass = signingValue("NF_KEY_PASSWORD", "keyPassword") ?: ksPass
val haveReleaseKey = ksFile != null && ksPass != null && ksAlias != null && file(ksFile).exists()

android {
    namespace = "app.noteflow.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.noteflow.android"
        minSdk = 24
        targetSdk = 36          // Google Play requires API 36 for new apps and updates (from 31 Aug 2026)
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "WEB_ENGINE", "\"NoteFlow web engine (bundled)\"")
    }

    signingConfigs {
        if (haveReleaseKey) {
            create("release") {
                storeFile = file(ksFile!!)
                storePassword = ksPass
                keyAlias = ksAlias
                keyPassword = ksKeyPass
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Without a release key (a plain local build) the APK is signed with the debug key so it still installs.
            signingConfig = if (haveReleaseKey) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures { buildConfig = true }

    // The web engine is already compressed in places (wasm, fonts); keep these readable fast.
    androidResources { noCompress += listOf("wasm", "woff2", "mjs") }

    packaging { resources { excludes += "/META-INF/{AL2.0,LGPL2.1}" } }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

kotlin { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("androidx.webkit:webkit:1.14.0")
}

// Prints where the signing key came from, so a CI log shows it.
gradle.taskGraph.whenReady {
    if (allTasks.any { it.name.contains("Release", ignoreCase = true) }) {
        println(if (haveReleaseKey) "NoteFlow: release APK/AAB is signed with the configured release key."
                else "NoteFlow: NO release key configured - release output is signed with the DEBUG key (fine for testing only).")
    }
}
