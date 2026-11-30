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
import android.Manifest
import android.app.DownloadManager
import android.content.pm.PackageManager
import android.os.Environment
import android.os.Message
import android.view.ViewGroup
import android.webkit.URLUtil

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

    // Finestre aperte dal sito (nuova scheda, popup di pagamento/accesso): si aprono SOPRA la pagina,
    // come una scheda di Chrome, invece di sostituirla
    private var popup: WebView? = null
    private var popupBox: LinearLayout? = null

    // Richieste di posizione / fotocamera in attesa della risposta di Android
    private var geoAttesa: Pair<String, GeolocationPermissions.Callback>? = null
    private var mediaAttesa: PermissionRequest? = null
    private val codiceGeo = 3001
    private val codiceMedia = 3002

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
            setSupportMultipleWindows(true)      // nuove schede/popup: vedi onCreateWindow
            setGeolocationEnabled(true)
            // Senza questo i siti vedono una WebView ("wv") e servono la versione desktop,
            // o la bloccano del tutto: ci presentiamo come Chrome su Android.
            userAgentString = userAgentString
                .replace("; wv", "")
                .replace(Regex("Version/[0-9.]+ "), "")
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        ComeChrome.applica(web)                  // niente X-Requested-With, client hints da Chrome
        web.addJavascriptInterface(JsBridge(this), "CRBridge")
        web.setDownloadListener { url, ua, disp, mime, _ -> scarica(url, ua, disp, mime) }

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

            // Il motore della pagina si è chiuso (memoria): invece di far chiudere l'app si ricarica
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Diagnostica.aggiungi(this@MainActivity, "la pagina si è bloccata (memoria): ricarico")
                recreate()
                return true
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

            // window.open / link con target="_blank": finestra sopra la pagina, chiudibile
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val nuova = apriPopup()
                (resultMsg.obj as WebView.WebViewTransport).webView = nuova
                resultMsg.sendToTarget()
                return true
            }

            override fun onCloseWindow(window: WebView) { chiudiPopup() }

            // Il sito chiede la posizione: come Chrome, si chiede il permesso ad Android
            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                if (haPermesso(Manifest.permission.ACCESS_FINE_LOCATION) || haPermesso(Manifest.permission.ACCESS_COARSE_LOCATION)) {
                    callback.invoke(origin, true, false)
                } else {
                    geoAttesa = origin to callback
                    requestPermissions(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION), codiceGeo)
                }
            }

            // Il sito chiede fotocamera/microfono (riconoscimento video, foto del documento)
            override fun onPermissionRequest(request: PermissionRequest) {
                val servono = permessiPer(request.resources)
                if (servono.all { haPermesso(it) }) {
                    runOnUiThread { request.grant(request.resources) }
                } else {
                    mediaAttesa = request
                    requestPermissions(servono.toTypedArray(), codiceMedia)
                }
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

    /** Finestra aperta dal sito: occupa lo schermo sopra la pagina, con "✕ Chiudi" in alto. */
    @Suppress("SetJavaScriptEnabled")
    private fun apriPopup(): WebView {
        chiudiPopup()
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFFFFFFFF.toInt())
            isClickable = true
        }
        val chiudi = Button(this).apply {
            text = "✕  Chiudi questa finestra e torna alla pagina"
            setOnClickListener { chiudiPopup() }
        }
        val w = WebView(this)
        with(w.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            javaScriptCanOpenWindowsAutomatically = true
            userAgentString = web.settings.userAgentString
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(w, true)
        ComeChrome.applica(w)
        w.setDownloadListener { url, ua, disp, mime, _ -> scarica(url, ua, disp, mime) }
        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !request.url.toString().startsWith("http")
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onCloseWindow(window: WebView) { chiudiPopup() }
        }
        box.addView(chiudi, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        box.addView(w, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        addContentView(box, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        popup = w; popupBox = box
        return w
    }

    private fun chiudiPopup() {
        val box = popupBox ?: return
        popup?.let { it.stopLoading(); it.destroy() }
        (box.parent as? ViewGroup)?.removeView(box)
        popup = null; popupBox = null
    }

    /** Download (contratti, ricevute in PDF): come Chrome, finiscono nella cartella Download. */
    private fun scarica(url: String, ua: String, disp: String?, mime: String?) {
        if (!url.startsWith("http")) {
            Toast.makeText(this, "Questo file non si può scaricare dall'app", Toast.LENGTH_LONG).show()
            return
        }
        try {
            val nome = URLUtil.guessFileName(url, disp, mime)
            val req = DownloadManager.Request(Uri.parse(url)).apply {
                setMimeType(mime)
                addRequestHeader("User-Agent", ua)
                CookieManager.getInstance().getCookie(url)?.let { addRequestHeader("Cookie", it) }
                setTitle(nome)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, nome)
            }
            getSystemService(DownloadManager::class.java)?.enqueue(req)
            Toast.makeText(this, "Download di $nome avviato", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Diagnostica.aggiungi(this, "download non riuscito: ${e.message}")
            Toast.makeText(this, "⚠ Download non riuscito", Toast.LENGTH_LONG).show()
        }
    }

    private fun haPermesso(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    private fun permessiPer(risorse: Array<String>): List<String> = buildList {
        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in risorse) add(Manifest.permission.CAMERA)
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in risorse) add(Manifest.permission.RECORD_AUDIO)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val ok = grantResults.isNotEmpty() && grantResults.any { it == PackageManager.PERMISSION_GRANTED }
        when (requestCode) {
            codiceGeo -> geoAttesa?.let { (origin, cb) -> cb.invoke(origin, ok, false) }.also { geoAttesa = null }
            codiceMedia -> mediaAttesa?.let { req ->
                val concessi = req.resources.filter { r -> permessiPer(arrayOf(r)).all { haPermesso(it) } }
                if (concessi.isNotEmpty()) req.grant(concessi.toTypedArray()) else req.deny()
            }.also { mediaAttesa = null }
        }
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
        popup?.let { p -> if (p.canGoBack()) p.goBack() else chiudiPopup(); return }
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
