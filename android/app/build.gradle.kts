plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "it.andrea.compilaregistrazione"
    compileSdk = 34

    defaultConfig {
        applicationId = "it.andrea.compilaregistrazione"
        minSdk = 26
        targetSdk = 34
        versionCode = 12008
        versionName = "1.9.107"
    }

    // Su GitHub (compilazione automatica) la chiave del Mac arriva da CR_KEYSTORE: così l'APK ha
    // la stessa firma delle versioni già installate. Sul Mac la variabile non c'è e non cambia nulla.
    signingConfigs {
        getByName("debug") {
            System.getenv("CR_KEYSTORE")?.takeIf { it.isNotBlank() }?.let {
                storeFile = file(it)
                storePassword = "android"
                keyAlias = "androiddebugkey"
                keyPassword = "android"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.11.0")
}
