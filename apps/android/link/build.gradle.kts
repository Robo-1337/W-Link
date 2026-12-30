plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

// W-Link's wire protocol for Android, shared by the phone companion (:app) and the Android node (:node):
// identity, pairing (CPace), and sealed messages. Checked byte for byte against packages/core (src/test).
android {
    namespace = "app.wlink.link"
    compileSdk = 35
    defaultConfig {
        minSdk = 30
        consumerProguardFiles("consumer-rules.pro")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    // Android's org.json is only a stub in JVM unit tests.
    testImplementation("org.json:json:20240303")
}
