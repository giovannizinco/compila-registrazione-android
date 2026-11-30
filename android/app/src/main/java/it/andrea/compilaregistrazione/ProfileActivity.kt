package it.andrea.compilaregistrazione

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.*
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * Schermata "Profilo": è la stessa popup.html dell'estensione, caricata dagli asset.
 * Così i campi, il salvataggio automatico, la cronologia delle registrazioni e
 * l'esportazione/importazione JSON sono identici a quelli su computer.
 */
class ProfileActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val fileChooserCode = 2002

    @Suppress("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)

        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        web.addJavascriptInterface(JsBridge(this), "CRBridge")
        // shim.js deve esistere PRIMA che parta popup.js: con addDocumentStartJavaScript è garantito.
        // (onPageStarted resta come ripiego per le WebView vecchie: lo shim non si carica due volte)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, asset("shim.js"), setOf("*"))
        }

        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                view.evaluateJavascript(asset("shim.js"), null) // prima di popup.js
            }

            override fun onPageFinished(view: WebView, url: String) {
                // Adatta la finestra dell'estensione (larga 420px) allo schermo del telefono e
                // nasconde i due pulsanti che hanno senso solo con le schede del browser desktop.
                view.evaluateJavascript(
                    """
                    (function(){
                      var m = document.querySelector('meta[name=viewport]');
                      if (!m) { m = document.createElement('meta'); m.name='viewport'; document.head.appendChild(m); }
                      m.content = 'width=device-width, initial-scale=1';
                      document.documentElement.classList.add('mobile');  // attiva lo stile da telefono
                      var s = document.createElement('style');
                      s.textContent = '#fill,#import{display:none!important}';
                      document.head.appendChild(s);
                      if (window.__crReload) window.__crReload();   // rilegge il profilo dal ponte nativo
                    })();
                    """.trimIndent(), null
                )
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), fileChooserCode); true
                } catch (e: Exception) { filePathCallback = null; false }
            }

            override fun onConsoleMessage(cm: ConsoleMessage): Boolean {
                android.util.Log.d("CompilaReg", "profilo: ${cm.message()}")
                return true
            }
        }

        web.loadUrl("file:///android_asset/popup.html")
    }

    override fun onResume() {
        super.onResume()
        // Tornando dalla schermata del browser il profilo può essere cambiato (pulsante Importa)
        web.evaluateJavascript("window.__crReload && window.__crReload()", null)
    }

    private fun asset(name: String): String = try {
        assets.open(name).bufferedReader().use { it.readText() }
    } catch (e: Exception) { "" }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == fileChooserCode) {
            val cb = filePathCallback ?: return
            filePathCallback = null
            cb.onReceiveValue(
                if (resultCode == Activity.RESULT_OK) WebChromeClient.FileChooserParams.parseResult(resultCode, data)
                else null
            )
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onSupportNavigateUp(): Boolean { finish(); return true }
}
