plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "it.andrea.compilaregistrazione"
    compileSdk = 35

    defaultConfig {
        applicationId = "it.andrea.compilaregistrazione"
        minSdk = 26
        targetSdk = 34
        versionCode = 12011
        versionName = "1.9.110"
        // GeckoView porta il motore nativo di Firefox: solo i telefoni a 64 bit, per non far
        // diventare l'APK enorme (con tutte le architetture supererebbe i 200 MB)
        ndk { abiFilters += listOf("arm64-v8a") }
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
    // Librerie native (GeckoView) compresse dentro l'APK: senza, l'APK passa i 170 MB e GitHub
    // non accetta file oltre i 100 MB. Android le estrae all'installazione.
    packaging { jniLibs { useLegacyPackaging = true } }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.11.0")
    // Motore Firefox, scelto nel Profilo in alternativa alla WebView (serie 140: le più recenti chiedono compileSdk 37 e AGP 9)
    implementation("org.mozilla.geckoview:geckoview:140.+")
}
