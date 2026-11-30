package it.andrea.compilaregistrazione

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.webkit.*
import android.widget.*
import androidx.appcompat.app.AppCompatActivity

/**
 * Browser minimo con dentro il motore dell'estensione: si naviga sul sito del bookmaker,
 * si tocca ⚡ e il form di registrazione viene compilato con i dati salvati nel profilo.
 *
 * Il motore è lo stesso file content.js dell'estensione Chrome, caricato dagli asset e
 * iniettato in ogni pagina insieme a shim.js (che ricrea le API chrome.*).
 */
class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var urlBar: EditText
    private lateinit var progress: ProgressBar
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserCode = 1001
    private val homePage = "https://www.google.com"
    private val prefs by lazy { getSharedPreferences("browser", MODE_PRIVATE) }
    private var ultimoIndietro = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        web = findViewById(R.id.web)
        urlBar = findViewById(R.id.urlBar)
        progress = findViewById(R.id.progress)

        setupWebView()

        urlBar.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                web.loadUrl(normalizeUrl(urlBar.text.toString())); true
            } else false
        }

        findViewById<ImageButton>(R.id.btnBack).setOnClickListener { if (web.canGoBack()) web.goBack() }
        findViewById<ImageButton>(R.id.btnReload).setOnClickListener { web.reload() }
        findViewById<Button>(R.id.btnProfile).setOnClickListener {
            startActivity(Intent(this, ProfileActivity::class.java))
        }
        findViewById<Button>(R.id.btnFill).setOnClickListener { compila() }
        findViewById<Button>(R.id.btnImport).setOnClickListener { importaDallaPagina() }
        // Tenendo premuto ⚡ si apre il registro dei problemi
        findViewById<Button>(R.id.btnFill).setOnLongClickListener { mostraDiagnostica(); true }

        // Come Chrome: si riparte da dove eri rimasto. Se Android aveva chiuso l'app per liberare
        // memoria (mentre leggevi un SMS o sceglievi una foto) si ripristina anche la cronologia;
        // se l'app era stata chiusa del tutto si riapre almeno l'ultima pagina visitata.
        val ripristinata = savedInstanceState?.let { web.restoreState(it) } != null
        if (!ripristinata) {
            val ultimo = savedInstanceState?.getString("url") ?: prefs.getString("ultimoUrl", null)
            web.loadUrl(ultimo?.takeIf { it.startsWith("http") } ?: homePage)
        }
    }

    /** Sito + percorso, senza parametri (possono contenere dati personali o chiavi). */
    private fun percorso(u: Uri): String = "${u.host ?: ""}${u.path ?: ""}"

    private fun normalizeUrl(raw: String): String {
        val t = raw.trim()
        if (t.isEmpty()) return homePage
        return when {
            t.startsWith("http://") || t.startsWith("https://") -> t
            t.contains(" ") || !t.contains(".") -> "https://www.google.com/search?q=" + Uri.encode(t)
            else -> "https://$t"
        }
    }

    @Suppress("SetJavaScriptEnabled")
    private fun setupWebView() {
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = true
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = true
            javaScriptCanOpenWindowsAutomatically = true
            // Senza questo i siti vedono una WebView ("wv") e servono la versione desktop,
            // o la bloccano del tutto: ci presentiamo come Chrome su Android.
            userAgentString = userAgentString
                .replace("; wv", "")
                .replace(Regex("Version/[0-9.]+ "), "")
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        web.addJavascriptInterface(JsBridge(this), "CRBridge")

        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                injectEngine()
            }

            // Le SPA cambiano pagina senza ricaricare: reinietta quando cambia l'indirizzo
            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                urlBar.setText(url)
                if (url.startsWith("http")) prefs.edit().putString("ultimoUrl", url).apply()
                view.postDelayed({ injectEngine() }, 600)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    val msg = "caricamento fallito: ${error.description} (${request.url})"
                    Diagnostica.aggiungi(this@MainActivity, msg)
                    Toast.makeText(this@MainActivity, "⚠ ${error.description}", Toast.LENGTH_LONG).show()
                } else if (request.method != "GET") {
                    // invii in background (caricamento documenti, moduli): se cadono lo si scrive nel registro
                    Diagnostica.aggiungi(this@MainActivity, "invio ${request.method} fallito: ${error.description} (${percorso(request.url)})")
                }
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame) {
                    Diagnostica.aggiungi(this@MainActivity, "errore ${response.statusCode} su ${request.url}")
                } else if (request.method != "GET" || response.statusCode == 413) {
                    // es. 413 = file troppo grande per il sito, 403/500 = invio rifiutato dal server
                    Diagnostica.aggiungi(this@MainActivity, "risposta ${response.statusCode} a ${request.method} ${percorso(request.url)}")
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url.toString()
                if (u.startsWith("http")) return false   // i siti restano sempre qui dentro
                // intent:// (link "apri nell'app"): se c'è un indirizzo web di ripiego si resta qui
                if (u.startsWith("intent:")) {
                    return try {
                        val intent = Intent.parseUri(u, Intent.URI_INTENT_SCHEME)
                        val ripiego = intent.getStringExtra("browser_fallback_url")
                        if (ripiego != null && ripiego.startsWith("http")) view.loadUrl(ripiego)
                        else startActivity(intent)
                        true
                    } catch (e: Exception) { true }
                }
                // Schemi non web (tel:, mailto:, app della banca): li passa al sistema
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url)); true
                } catch (e: Exception) { true }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onConsoleMessage(cm: ConsoleMessage): Boolean {
                android.util.Log.d("CompilaReg", "${cm.message()} (${cm.lineNumber()})")
                if (cm.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    Diagnostica.aggiungi(this@MainActivity, "pagina: ${cm.message()}")
                }
                return true
            }

            // Serve per i campi "carica documento" dei bookmaker
            override fun onShowFileChooser(
                view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), fileChooserCode); true
                } catch (e: Exception) {
                    filePathCallback = null; false
                }
            }
        }
    }

    /** Carica shim.js (API chrome.*) e content.js (motore) dentro la pagina aperta. */
    private fun injectEngine() {
        val js = StringBuilder()
        js.append(asset("shim.js")).append("\n;\n").append(asset("content.js"))
        web.evaluateJavascript(js.toString(), null)
    }

    private fun compila() {
        // Lo stesso comando di debug dell'estensione: fa partire la compilazione nella pagina
        web.evaluateJavascript(
            "(function(){ if (!window.chrome || !window.chrome.__crShim) return 'no-engine';" +
                " document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'run'})); return 'ok'; })()"
        ) { res ->
            if (res != null && res.contains("no-engine")) {
                injectEngine()
                web.postDelayed({
                    web.evaluateJavascript(
                        "document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'run'}))", null
                    )
                }, 800)
            }
        }
    }

    /** Legge i dati dalla pagina aperta (anche schede anagrafiche di sola lettura) e li salva nel profilo. */
    private fun importaDallaPagina() {
        val vai = {
            web.evaluateJavascript(
                "document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'scrape'}))", null
            )
        }
        web.evaluateJavascript("!!(window.chrome && window.chrome.__crShim)") { res ->
            if (res == "true") vai() else { injectEngine(); web.postDelayed({ vai() }, 800) }
        }
    }

    /** Registro dei problemi: errori della pagina, della rete e del motore. */
    private fun mostraDiagnostica() {
        androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle("Diagnostica")
            .setMessage(Diagnostica.testo())
            .setPositiveButton("Chiudi", null)
            .setNeutralButton("Svuota") { _, _ -> Diagnostica.svuota(this) }
            .setNegativeButton("Copia") { _, _ ->
                val cb = getSystemService(android.content.ClipboardManager::class.java)
                cb?.setPrimaryClip(android.content.ClipData.newPlainText("diagnostica", Diagnostica.testo()))
                Toast.makeText(this, "Copiato", Toast.LENGTH_SHORT).show()
            }
            .show()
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

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)          // cronologia avanti/indietro, come una scheda di Chrome
        outState.putString("url", web.url)
    }

    override fun onPause() {
        super.onPause()
        // I cookie (accessi, sessioni, passi della registrazione) si scrivono subito su disco:
        // se Android chiude l'app in background, tornando si è ancora dentro al sito
        CookieManager.getInstance().flush()
        web.url?.takeIf { it.startsWith("http") }?.let { prefs.edit().putString("ultimoUrl", it).apply() }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (web.canGoBack()) { web.goBack(); return }
        // Niente più pagine indietro: per uscire serve un secondo tocco, così non si esce per sbaglio
        val ora = System.currentTimeMillis()
        if (ora - ultimoIndietro < 2000) {
            @Suppress("DEPRECATION") super.onBackPressed()
        } else {
            ultimoIndietro = ora
            Toast.makeText(this, "Premi di nuovo Indietro per uscire", Toast.LENGTH_SHORT).show()
        }
    }
}
