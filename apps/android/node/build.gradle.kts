import java.time.LocalDateTime
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val buildTime: String = LocalDateTime.now().withNano(0).toString().replace('T', ' ')

// Same release key as the companion (keystore.properties, outside the repository).
val signing = Properties().apply {
    val file = rootProject.file("keystore.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

// W-Link Node for Android: this device becomes a W-Link node.
android {
    namespace = "app.wlink.node"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.wlink.node"
        // Android 11: Wireless debugging (the ADB bridge), TLS 1.3 server sockets, and the Keystore features used.
        minSdk = 30
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "BUILD_TIME", "\"$buildTime\"")
    }

    signingConfigs {
        if (signing.getProperty("storeFile") != null) {
            create("release") {
                storeFile = file(signing.getProperty("storeFile"))
                storePassword = signing.getProperty("storePassword")
                keyAlias = signing.getProperty("keyAlias")
                keyPassword = signing.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"
            resValue("string", "app_name", "W-Link Node dev")
        }
        release {
            resValue("string", "app_name", "W-Link Node")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module", "kotlin/**", "DebugProbesKt.bin")
    }
}

dependencies {
    // Like the companion: nothing at run time but Kotlin's standard library and the shared protocol module.
    implementation(project(":link"))
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
