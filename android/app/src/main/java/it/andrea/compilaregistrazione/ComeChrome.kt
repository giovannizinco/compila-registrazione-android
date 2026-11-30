package it.andrea.compilaregistrazione

import android.webkit.WebView
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

/**
 * Fa presentare la WebView ai siti come Chrome per Android, il più possibile.
 *
 * Una WebView si distingue da Chrome in tre punti che i sistemi anti-bot dei siti guardano:
 *  1. lo user agent contiene "; wv" e "Version/4.0" (tolti in MainActivity);
 *  2. ogni richiesta porta l'intestazione X-Requested-With con il nome dell'app;
 *  3. i "client hints" (Sec-CH-UA) dichiarano il marchio "Android WebView" invece di "Google Chrome".
 * Quando una richiesta in background (per esempio l'invio dei documenti) viene bloccata per questo,
 * il sito resta con la rotellina che gira all'infinito.
 */
object ComeChrome {

    fun applica(web: WebView) {
        val settings = web.settings

        // 2. niente X-Requested-With: lista vuota = non inviarla a nessun sito
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
                WebSettingsCompat.setRequestedWithHeaderOriginAllowList(settings, emptySet())
            }
        } catch (e: Throwable) { /* WebView troppo vecchia: si va avanti com'è */ }

        // 3. client hints: "Google Chrome" al posto di "Android WebView", stessa versione del motore
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.USER_AGENT_METADATA)) {
                val attuale = WebSettingsCompat.getUserAgentMetadata(settings)
                val chromium = attuale.brandVersionList.firstOrNull { it.brand == "Chromium" }
                    ?: attuale.brandVersionList.firstOrNull { it.brand.contains("WebView") }
                if (chromium != null) {
                    val marchi = attuale.brandVersionList
                        .filter { !it.brand.contains("WebView") && it.brand != "Google Chrome" }
                        .toMutableList()
                    marchi.add(
                        UserAgentMetadata.BrandVersion.Builder()
                            .setBrand("Google Chrome")
                            .setMajorVersion(chromium.majorVersion)
                            .setFullVersion(chromium.fullVersion)
                            .build()
                    )
                    if (marchi.none { it.brand == "Chromium" }) {
                        marchi.add(
                            UserAgentMetadata.BrandVersion.Builder()
                                .setBrand("Chromium")
                                .setMajorVersion(chromium.majorVersion)
                                .setFullVersion(chromium.fullVersion)
                                .build()
                        )
                    }
                    WebSettingsCompat.setUserAgentMetadata(
                        settings,
                        UserAgentMetadata.Builder(attuale).setBrandVersionList(marchi).build()
                    )
                }
            }
        } catch (e: Throwable) { /* se non si può, restano i client hints della WebView */ }
    }
}
