package it.andrea.compilaregistrazione

import android.Manifest
import android.app.Activity
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.Message
import android.view.View
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.webkit.*
import android.widget.*
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray

/**
 * Browser con dentro il motore dell'estensione: si naviga sul sito del bookmaker,
 * si tocca ⚡ e il form di registrazione viene compilato con i dati salvati nel profilo.
 *
 * Si comporta il più possibile come Chrome per Android:
 *  - più schede (contatore in alto; i link "nuova scheda" e window.open aprono una scheda vera);
 *  - ai siti si presenta come Chrome mobile (user agent, client hints, niente X-Requested-With);
 *  - le schede sopravvivono se Android chiude l'app in background;
 *  - download nella cartella Download, permessi di posizione e fotocamera chiesti come Chrome.
 *
 * Il motore è lo stesso file content.js dell'estensione Chrome, caricato dagli asset e
 * iniettato in ogni pagina insieme a shim.js (che ricrea le API chrome.*).
 */
class MainActivity : AppCompatActivity() {

    private lateinit var contenitore: FrameLayout
    private lateinit var urlBar: EditText
    private lateinit var progress: ProgressBar
    private lateinit var contatore: TextView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserCode = 1001
    private val homePage = "https://www.google.com"
    private val prefs by lazy { getSharedPreferences("browser", MODE_PRIVATE) }
    private var ultimoIndietro = 0L

    /** Le schede aperte, in ordine; "attiva" è quella sullo schermo. */
    private val schede = mutableListOf<WebView>()
    private var attiva = 0
    /** Scheda → scheda che l'ha aperta (Indietro sulla nuova scheda torna lì, come Chrome). */
    private val apertaDa = mutableMapOf<WebView, WebView>()
    /**
     * Schede addormentate (come Chrome): la pagina è stata scaricata per liberare memoria e resta
     * solo l'indirizzo; si ricarica quando ci torni. Nell'app tutte le schede vivono nello stesso
     * processo: con 9 siti aperti, la pagina dei documenti faceva chiudere tutto per memoria.
     */
    private val addormentate = mutableMapOf<WebView, String>()
    private val titoliAddormentate = mutableMapOf<WebView, String>()
    private val usate = mutableListOf<WebView>()   // dalla più recente
    private val MAX_VIVE = 2                         // la scheda attiva + quella usata prima
    private fun urlDi(w: WebView): String? = addormentate[w] ?: w.url

    /** La scheda attiva: tutto il resto dell'app (Compila, Importa…) lavora su questa. */
    private val web: WebView get() = schede[attiva]

    // Richieste di posizione / fotocamera in attesa della risposta di Android
    private var geoAttesa: Pair<String, GeolocationPermissions.Callback>? = null
    private var mediaAttesa: PermissionRequest? = null
    private val codiceGeo = 3001
    private val codiceMedia = 3002

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CrashLog.installa(this)
        setContentView(R.layout.activity_main)

        contenitore = findViewById(R.id.schede)
        urlBar = findViewById(R.id.urlBar)
        progress = findViewById(R.id.progress)
        contatore = findViewById(R.id.btnTabs)

        // Barra dell'indirizzo come in Chrome: qualunque conferma la apre — "Vai", "Fatto", "Cerca"
        // della tastiera del telefono e anche il tasto Invio di una tastiera fisica / del PC
        // (che arriva come evento di tasto, senza azione: prima veniva ignorato)
        urlBar.setOnEditorActionListener { _, actionId, event ->
            val invio = event != null && event.keyCode == KeyEvent.KEYCODE_ENTER
            if (invio && event!!.action != KeyEvent.ACTION_DOWN) return@setOnEditorActionListener true
            if (invio || actionId != EditorInfo.IME_ACTION_NONE) { apriIndirizzo(); true } else false
        }
        urlBar.setOnKeyListener { _, keyCode, event ->
            if (keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) {
                if (event.action == KeyEvent.ACTION_DOWN) apriIndirizzo()
                true
            } else false
        }
        // Toccando la barra si seleziona tutto l'indirizzo, così si riscrive subito
        urlBar.setSelectAllOnFocus(true)

        findViewById<ImageButton>(R.id.btnBack).setOnClickListener { if (web.canGoBack()) web.goBack() }
        findViewById<ImageButton>(R.id.btnReload).setOnClickListener { web.reload() }
        contatore.setOnClickListener { mostraSchede() }
        findViewById<Button>(R.id.btnProfile).setOnClickListener {
            startActivity(Intent(this, ProfileActivity::class.java))
        }
        findViewById<Button>(R.id.btnFill).setOnClickListener { compila() }
        findViewById<Button>(R.id.btnStop).setOnClickListener {
            web.evaluateJavascript("document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'stop'}))", null)
        }
        findViewById<Button>(R.id.btnImport).setOnClickListener { importaDallaPagina() }
        // Tenendo premuto ⚡ si apre il registro dei problemi
        findViewById<Button>(R.id.btnFill).setOnLongClickListener { mostraDiagnostica(); true }

        ripristinaSchede(savedInstanceState)
        apriDaIntent(intent)
    }

    /** Link aperto dal Profilo (lista "Da registrare"): nuova scheda con quel sito. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        apriDaIntent(intent)
    }

    private fun apriDaIntent(i: Intent?) {
        if (i == null) return
        val url = i.getStringExtra(EXTRA_APRI) ?: return
        i.removeExtra(EXTRA_APRI)
        if (!url.startsWith("https://") && !url.startsWith("http://")) return
        val w = creaScheda()
        w.loadUrl(url)
        mostra(schede.indexOf(w))
    }

    /* ------------------------------------------------------------------ */
    /*  Schede                                                             */
    /* ------------------------------------------------------------------ */

    /**
     * Come Chrome si riparte da dove eri: se Android aveva chiuso l'app per liberare memoria si
     * ripristinano tutte le schede con la loro cronologia; se l'app era stata chiusa del tutto si
     * riaprono gli indirizzi delle schede che avevi.
     */
    private fun ripristinaSchede(stato: Bundle?) {
        val n = stato?.getInt("schede", 0) ?: 0
        if (n > 0) {
            val att = stato!!.getInt("attiva", 0).coerceIn(0, n - 1)
            for (i in 0 until n) {
                val w = creaScheda()
                val url = stato.getString("url_$i") ?: homePage
                if (i != att) { addormentate[w] = url; continue }   // le altre si caricano quando le apri
                val b = stato.getBundle("scheda_$i")
                if (b == null || w.restoreState(b) == null) w.loadUrl(url)
            }
            mostra(att)
            return
        }
        val salvate = try { JSONArray(prefs.getString("schedeUrl", "[]")) } catch (e: Exception) { JSONArray() }
        val indirizzi = (0 until salvate.length()).map { salvate.optString(it) }.filter { it.startsWith("http") }
        if (indirizzi.isEmpty()) {
            val ultimo = prefs.getString("ultimoUrl", null)?.takeIf { it.startsWith("http") }
            creaScheda().loadUrl(ultimo ?: homePage)
            mostra(0)
        } else {
            // si carica solo la scheda che stavi usando: le altre dormono finché non le apri
            indirizzi.forEach { addormentate[creaScheda()] = it }
            mostra(prefs.getInt("schedaAttiva", 0).coerceIn(0, schede.size - 1))
        }
    }

    private fun salvaSchede() {
        val arr = JSONArray()
        schede.forEach { w -> (urlDi(w) ?: w.originalUrl)?.takeIf { it.startsWith("http") }?.let { arr.put(it) } }
        prefs.edit()
            .putString("schedeUrl", arr.toString())
            .putInt("schedaAttiva", attiva)
            .putString("ultimoUrl", web.url)
            .apply()
    }

    /** Crea una scheda nuova (non la mostra e non carica niente). */
    private fun creaScheda(apertaDaScheda: WebView? = null): WebView {
        val w = WebView(this)
        configura(w)
        w.visibility = View.GONE
        contenitore.addView(w, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        schede.add(w)
        if (apertaDaScheda != null) apertaDa[w] = apertaDaScheda
        aggiornaContatore()
        return w
    }

    private fun mostra(indice: Int) {
        attiva = indice.coerceIn(0, schede.size - 1)
        val ora = schede[attiva]
        addormentate.remove(ora)?.let { url -> titoliAddormentate.remove(ora); ora.loadUrl(url) }   // si risveglia
        usate.remove(ora); usate.add(0, ora)
        usate.retainAll { it in schede }
        // oltre le schede più recenti, le altre si addormentano e liberano memoria
        schede.filter { it !== ora && it !in addormentate && usate.indexOf(it).let { u -> u < 0 || u >= MAX_VIVE } }
            .forEach { addormenta(it) }
        schede.forEachIndexed { i, w ->
            w.visibility = if (i == attiva) View.VISIBLE else View.GONE
            if (i == attiva) w.onResume() else w.onPause()
        }
        urlBar.setText(web.url ?: "")
        progress.visibility = if (web.progress in 1..99) View.VISIBLE else View.GONE
        aggiornaContatore()
        salvaSchede()
    }

    /** Scarica la pagina di una scheda in secondo piano, tenendo indirizzo e titolo. */
    private fun addormenta(w: WebView) {
        val i = schede.indexOf(w)
        if (i < 0 || i == attiva || w in addormentate) return
        val url = w.url?.takeIf { it.startsWith("http") } ?: return
        val nuova = WebView(this)
        configura(nuova)
        nuova.visibility = View.GONE
        val pos = contenitore.indexOfChild(w)
        contenitore.removeView(w)
        contenitore.addView(nuova, if (pos >= 0) pos else contenitore.childCount,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        schede[i] = nuova
        apertaDa[w]?.let { apertaDa[nuova] = it }
        apertaDa.remove(w)
        apertaDa.entries.forEach { if (it.value === w) it.setValue(nuova) }
        usate.remove(w)
        titoliAddormentate[nuova] = w.title ?: ""
        addormentate[nuova] = url
        try { w.stopLoading(); w.destroy() } catch (e: Exception) {}
    }

    private fun chiudiScheda(w: WebView) {
        val i = schede.indexOf(w)
        if (i < 0) return
        val torna = apertaDa[w]?.takeIf { it in schede }
        schede.removeAt(i)
        apertaDa.remove(w)
        apertaDa.entries.removeAll { it.value == w }
        addormentate.remove(w); titoliAddormentate.remove(w); usate.remove(w)
        contenitore.removeView(w)
        w.stopLoading(); w.destroy()
        if (schede.isEmpty()) { creaScheda().loadUrl(homePage); mostra(0); return }
        val nuova = when {
            torna != null -> schede.indexOf(torna)
            i <= attiva -> (attiva - 1).coerceAtLeast(0)
            else -> attiva
        }
        mostra(nuova.coerceIn(0, schede.size - 1))
    }

    private fun nuovaScheda(url: String = homePage) {
        creaScheda().loadUrl(url)
        mostra(schede.size - 1)
        urlBar.requestFocus(); urlBar.selectAll()
    }

    private fun aggiornaContatore() {
        contatore.text = if (schede.size > 99) ":D" else schede.size.toString()
    }

    /** Elenco delle schede, come la panoramica di Chrome: tocca per aprire, ✕ per chiudere. */
    private fun mostraSchede() {
        val lista = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 8, 24, 8) }
        var dialogo: AlertDialog? = null
        schede.forEachIndexed { i, w ->
            val riga = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, 12, 0, 12)
                if (i == attiva) setBackgroundColor(0xFFE0E7FF.toInt())
            }
            val testo = TextView(this).apply {
                val dorme = w in addormentate
                val titolo = (if (dorme) titoliAddormentate[w] else w.title)?.takeIf { it.isNotBlank() } ?: "Nuova scheda"
                val host = (urlDi(w)?.let { Uri.parse(it).host } ?: "") + if (dorme) "  · in pausa" else ""
                text = "$titolo\n$host"
                textSize = 14f
                maxLines = 2
                setPadding(16, 0, 16, 0)
                setOnClickListener { mostra(i); dialogo?.dismiss() }
            }
            val chiudi = Button(this).apply {
                text = "✕"
                setOnClickListener { chiudiScheda(w); dialogo?.dismiss(); if (schede.size > 1) mostraSchede() }
            }
            riga.addView(testo, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            riga.addView(chiudi, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            lista.addView(riga)
        }
        if (schede.size > 1) {
            val tieni = Button(this).apply {
                text = "Tieni solo la scheda attuale"
                isAllCaps = false
                setOnClickListener { chiudiTutte(tieniAttiva = true); dialogo?.dismiss() }
            }
            lista.addView(tieni, 0, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        dialogo = AlertDialog.Builder(this)
            .setTitle("Schede aperte: ${schede.size}")
            .setView(ScrollView(this).apply { addView(lista) })
            .setPositiveButton("＋ Nuova scheda") { _, _ -> nuovaScheda() }
            .setNeutralButton("Chiudi tutte") { _, _ -> chiudiTutte(tieniAttiva = false) }
            .setNegativeButton("Annulla", null)
            .show()
    }

    /**
     * Chiude le schede e libera la loro memoria (utile prima di caricare i documenti su telefoni
     * con poca RAM). Con tieniAttiva resta aperta solo quella in uso, altrimenti si riparte da zero.
     */
    private fun chiudiTutte(tieniAttiva: Boolean) {
        val resta = if (tieniAttiva) schede.getOrNull(attiva) else null
        schede.filter { it !== resta }.forEach { w ->
            contenitore.removeView(w)
            apertaDa.remove(w)
            try { w.stopLoading(); w.loadUrl("about:blank"); w.destroy() } catch (e: Exception) {}
        }
        schede.retainAll { it === resta }
        apertaDa.clear()
        addormentate.keys.retainAll { it === resta }; titoliAddormentate.keys.retainAll { it === resta }; usate.retainAll { it === resta }
        if (schede.isEmpty()) creaScheda().loadUrl(homePage)
        mostra(0)
        Toast.makeText(this, if (tieniAttiva) "Chiuse le altre schede" else "Chiuse tutte le schede", Toast.LENGTH_SHORT).show()
    }

    /* ------------------------------------------------------------------ */
    /*  Configurazione di una scheda                                       */
    /* ------------------------------------------------------------------ */

    @Suppress("SetJavaScriptEnabled")
    private fun configura(w: WebView) {
        with(w.settings) {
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
            // o la bloccano del tutto: ci presentiamo come Chrome su Android (cellulare).
            userAgentString = userAgentString
                .replace("; wv", "")
                .replace(Regex("Version/[0-9.]+ "), "")
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(w, true)
        ComeChrome.applica(w)                    // niente X-Requested-With, client hints da Chrome
        w.addJavascriptInterface(JsBridge(this), "CRBridge")   // un ponte per scheda: i trasferimenti a pezzi non si mescolano
        w.setDownloadListener { url, ua, disp, mime, _ -> scarica(url, ua, disp, mime) }

        w.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                if (view === web) urlBar.setText(url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                injectEngine(view)
            }

            // Le SPA cambiano pagina senza ricaricare: reinietta quando cambia l'indirizzo
            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                if (view === web && !urlBar.hasFocus()) urlBar.setText(url)
                if (url.startsWith("http")) salvaSchede()
                view.postDelayed({ injectEngine(view) }, 600)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    val msg = "caricamento fallito: ${error.description} (${request.url})"
                    Diagnostica.aggiungi(this@MainActivity, msg)
                    if (view === web) Toast.makeText(this@MainActivity, "⚠ ${error.description}", Toast.LENGTH_LONG).show()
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
                val crash = detail.didCrash()
                val i = schede.indexOf(view)
                val url = addormentate[view] ?: view.url
                // Avviso e segnalazione una volta sola, per la scheda che stai usando (il processo è
                // unico: prima arrivavano 9 avvisi e 9 segnalazioni per lo stesso evento)
                if (i == attiva || i < 0) {
                    Diagnostica.aggiungi(this@MainActivity,
                        (if (crash) "la pagina è andata in crash" else "Android ha chiuso la pagina (memoria)") +
                            " su ${android.net.Uri.parse(url ?: "").host} · fase: ${JsBridge.ultimaFase} · schede: ${schede.size}, attive: ${schede.size - addormentate.size}")
                    JsBridge.segnalaCrash(this@MainActivity, url, crash, detail.rendererPriorityAtExit(), schede.size)
                    Toast.makeText(this@MainActivity,
                        if (crash) "⚠ La pagina si è bloccata ed è stata ricaricata (segnalazione inviata)"
                        else "⚠ Il telefono ha poca memoria: la pagina è stata ricaricata. Le altre schede sono in pausa",
                        Toast.LENGTH_LONG).show()
                }
                // Schede in secondo piano: si addormentano (si ricaricano quando le apri), invece di
                // ricaricarle tutte insieme, che faceva richiudere subito tutto per memoria
                if (i >= 0 && i != attiva && url != null && url.startsWith("http")) {
                    val nuova = WebView(this@MainActivity)
                    configura(nuova)
                    nuova.visibility = View.GONE
                    val pos = contenitore.indexOfChild(view)
                    contenitore.removeView(view)
                    contenitore.addView(nuova, if (pos >= 0) pos else contenitore.childCount,
                        FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                    schede[i] = nuova
                    apertaDa[view]?.let { apertaDa[nuova] = it }
                    apertaDa.remove(view)
                    apertaDa.entries.forEach { if (it.value === view) it.setValue(nuova) }
                    usate.remove(view)
                    titoliAddormentate[nuova] = titoliAddormentate.remove(view) ?: view.title ?: ""
                    addormentate.remove(view)
                    addormentate[nuova] = url
                    view.destroy()
                    return true
                }
                if (i >= 0) {
                    val nuova = WebView(this@MainActivity)
                    configura(nuova)
                    contenitore.removeView(view)
                    contenitore.addView(nuova, i.coerceAtMost(contenitore.childCount),
                        FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                    schede[i] = nuova
                    apertaDa[view]?.let { apertaDa[nuova] = it }
                    apertaDa.remove(view)
                    view.destroy()
                    nuova.loadUrl(url ?: homePage)
                    mostra(attiva)
                }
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

        w.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                if (view !== web) return
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onReceivedTitle(view: WebView, title: String?) { salvaSchede() }

            // window.open / link con target="_blank": scheda nuova, come Chrome
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val nuova = creaScheda(apertaDaScheda = view)
                mostra(schede.size - 1)
                (resultMsg.obj as WebView.WebViewTransport).webView = nuova
                resultMsg.sendToTarget()
                return true
            }

            // Il sito chiude la finestra che aveva aperto (window.close)
            override fun onCloseWindow(window: WebView) { chiudiScheda(window) }

            override fun onConsoleMessage(cm: ConsoleMessage): Boolean {
                android.util.Log.d("CompilaReg", "${cm.message()} (${cm.lineNumber()})")
                if (cm.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    Diagnostica.aggiungi(this@MainActivity, "pagina: ${cm.message()}")
                }
                return true
            }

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

    /* ------------------------------------------------------------------ */
    /*  Motore e comandi                                                   */
    /* ------------------------------------------------------------------ */

    /** Apre quello che c'è scritto nella barra (indirizzo o ricerca Google) e chiude la tastiera. */
    private fun apriIndirizzo() {
        val testo = urlBar.text.toString()
        if (testo.isBlank()) return
        web.loadUrl(normalizeUrl(testo))
        urlBar.clearFocus()
        web.requestFocus()
        getSystemService(android.view.inputmethod.InputMethodManager::class.java)
            ?.hideSoftInputFromWindow(urlBar.windowToken, 0)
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

    /** Carica shim.js (API chrome.*) e content.js (motore) dentro la pagina aperta. */
    private fun injectEngine(w: WebView = web) {
        val js = StringBuilder()
        js.append(asset("shim.js")).append("\n;\n").append(asset("content.js"))
        w.evaluateJavascript(js.toString(), null)
    }

    private fun compila() {
        val w = web
        // Lo stesso comando di debug dell'estensione: fa partire la compilazione nella pagina
        w.evaluateJavascript(
            "(function(){ if (!window.chrome || !window.chrome.__crShim) return 'no-engine';" +
                " document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'run'})); return 'ok'; })()"
        ) { res ->
            if (res != null && res.contains("no-engine")) {
                injectEngine(w)
                w.postDelayed({
                    w.evaluateJavascript(
                        "document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'run'}))", null
                    )
                }, 800)
            }
        }
    }

    /** Legge i dati dalla pagina aperta (anche schede anagrafiche di sola lettura) e li salva nel profilo. */
    private fun importaDallaPagina() {
        val w = web
        val vai = {
            w.evaluateJavascript(
                "document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'scrape'}))", null
            )
        }
        w.evaluateJavascript("!!(window.chrome && window.chrome.__crShim)") { res ->
            if (res == "true") vai() else { injectEngine(w); w.postDelayed({ vai() }, 800) }
        }
    }

    /** Registro dei problemi: errori della pagina, della rete e del motore. */
    private fun mostraDiagnostica() {
        AlertDialog.Builder(this)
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
        if (requestCode == codiceGeo) {
            geoAttesa?.let { (origin, cb) -> cb.invoke(origin, ok, false) }
            geoAttesa = null
        } else if (requestCode == codiceMedia) {
            mediaAttesa?.let { req ->
                val concessi = req.resources.filter { r -> permessiPer(arrayOf(r)).all { haPermesso(it) } }
                if (concessi.isNotEmpty()) req.grant(concessi.toTypedArray()) else req.deny()
            }
            mediaAttesa = null
        }
    }

    /**
     * Le foto scelte dalla galleria / Google Foto / Drive arrivano come collegamenti content:// la
     * cui dimensione o data di modifica "cambia" fra la scelta e l'invio: la WebView allora annulla
     * l'invio con net::ERR_UPLOAD_FILE_CHANGED (Casinò di Venezia) o resta appesa (Bgame).
     * Chrome non ha il problema; qui si fa una copia nell'app e si invia quella, che non cambia.
     */
    private fun copiaStabile(sorgente: Uri): Uri? = FotoUtil.copiaStabile(this, sorgente)

    private fun asset(name: String): String = try {
        assets.open(name).bufferedReader().use { it.readText() }
    } catch (e: Exception) { "" }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == fileChooserCode) {
            val cb = filePathCallback ?: return
            filePathCallback = null
            val scelti = if (resultCode == Activity.RESULT_OK)
                WebChromeClient.FileChooserParams.parseResult(resultCode, data) ?: data?.data?.let { arrayOf(it) }
            else null
            if (scelti.isNullOrEmpty()) { cb.onReceiveValue(null); return }
            // Copia in un thread a parte (foto di qualche MB), poi si consegna alla pagina
            Thread {
                val stabili = scelti.map { copiaStabile(it) ?: it }.toTypedArray()
                runOnUiThread { cb.onReceiveValue(stabili) }
            }.start()
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    /* ------------------------------------------------------------------ */
    /*  Ciclo di vita                                                      */
    /* ------------------------------------------------------------------ */

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        // cronologia avanti/indietro di ogni scheda, come Chrome
        outState.putInt("schede", schede.size)
        outState.putInt("attiva", attiva)
        schede.forEachIndexed { i, w ->
            val b = Bundle()
            w.saveState(b)
            outState.putBundle("scheda_$i", b)
            outState.putString("url_$i", urlDi(w))
        }
    }

    override fun onResume() {
        super.onResume()
        // Motore Firefox scelto nel Profilo: si passa a quel browser, sulla pagina aperta
        if (GeckoActivity.motoreFirefox(this)) {
            val url = schede.getOrNull(attiva)?.let { urlDi(it) }?.takeIf { it.startsWith("http") }
            startActivity(Intent(this, GeckoActivity::class.java).apply { if (url != null) putExtra(GeckoActivity.EXTRA_URL, url) })
            finish()
        }
    }

    override fun onPause() {
        super.onPause()
        // I cookie (accessi, sessioni, passi della registrazione) si scrivono subito su disco:
        // se Android chiude l'app in background, tornando si è ancora dentro al sito
        CookieManager.getInstance().flush()
        if (schede.isNotEmpty()) salvaSchede()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (web.canGoBack()) { web.goBack(); return }
        // Scheda aperta da un'altra (link "nuova scheda"): si chiude e si torna lì, come Chrome
        if (apertaDa[web] != null && schede.size > 1) { chiudiScheda(web); return }
        // Niente più pagine indietro: per uscire serve un secondo tocco, così non si esce per sbaglio
        val ora = System.currentTimeMillis()
        if (ora - ultimoIndietro < 2000) {
            @Suppress("DEPRECATION") super.onBackPressed()
        } else {
            ultimoIndietro = ora
            Toast.makeText(this, "Premi di nuovo Indietro per uscire", Toast.LENGTH_SHORT).show()
        }
    }

    companion object {
        const val EXTRA_APRI = "it.andrea.compilaregistrazione.APRI"
    }
}
