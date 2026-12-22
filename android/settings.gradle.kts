pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google(); mavenCentral()
        // GeckoView (motore di Firefox) è pubblicato solo sul Maven di Mozilla
        maven { url = uri("https://maven.mozilla.org/maven2/") }
    }
}
rootProject.name = "CompilaRegistrazione"
include(":app")
