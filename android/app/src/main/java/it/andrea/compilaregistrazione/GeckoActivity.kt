package it.andrea.compilaregistrazione

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject
import org.mozilla.geckoview.AllowOrDeny
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.WebExtension

/**
 * Browser con il motore di Firefox (GeckoView), in alternativa alla WebView di Chrome.
 * Il motore di compilazione è lo stesso content.js: gira come content script di un'estensione
 * interna (assets/gecko) e legge e scrive lo stesso profilo dell'app tramite i messaggi nativi.
 * Su alcuni siti (caricamento dei documenti) Firefox regge meglio la memoria.
 */
class GeckoActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_URL = "url"
        private var runtime: GeckoRuntime? = null
        private var estensione: WebExtension? = null
        private const val ID_EST = "motore@compilaregistrazione.it"
        private const val RICHIESTA_FILE = 41

        fun runtime(ctx: Context): GeckoRuntime =
            runtime ?: GeckoRuntime.create(ctx.applicationContext).also { runtime = it }

        /** Motore scelto nel profilo: "firefox" oppure quello di serie (WebView). */
        fun motoreFirefox(ctx: Context): Boolean = try {
            JSONObject(Store.readKeys(ctx, "[\"autofillProfile\"]")).optJSONObject("autofillProfile")
                ?.optString("motoreBrowser") == "firefox"
        } catch (e: Exception) { false }
    }

    private lateinit var view: GeckoView
    private lateinit var urlBar: EditText
    private lateinit var progress: ProgressBar
    private val session = GeckoSession()
    private var porta: WebExtension.Port? = null
    private var urlAttuale: String = ""
    private var puoTornare = false
    private val prefs by lazy { getSharedPreferences("gecko", MODE_PRIVATE) }
    private var fileInAttesa: GeckoSession.PromptDelegate.FilePrompt? = null
    private var rispostaFile: GeckoResult<GeckoSession.PromptDelegate.PromptResponse>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CrashLog.installa(this)
        costruisciSchermata()

        val rt = runtime(this)
        session.open(rt)
        view.setSession(session)

        session.navigationDelegate = object : GeckoSession.NavigationDelegate {
            override fun onLocationChange(s: GeckoSession, url: String?, perms: MutableList<GeckoSession.PermissionDelegate.ContentPermission>, userGesture: Boolean) {
                urlAttuale = url ?: ""
                if (!urlBar.hasFocus()) urlBar.setText(urlAttuale)
                if (urlAttuale.startsWith("http")) prefs.edit().putString("ultimo", urlAttuale).apply()
            }
            override fun onCanGoBack(s: GeckoSession, canGoBack: Boolean) { puoTornare = canGoBack }
            // finestre nuove (target=_blank, window.open): si aprono qui, nella stessa scheda
            override fun onNewSession(s: GeckoSession, uri: String): GeckoResult<GeckoSession>? {
                s.loadUri(uri); return null
            }
            override fun onLoadRequest(s: GeckoSession, req: GeckoSession.NavigationDelegate.LoadRequest): GeckoResult<AllowOrDeny>? {
                val u = req.uri
                if (u.startsWith("http") || u.startsWith("about:") || u.startsWith("data:") || u.startsWith("blob:") || u.startsWith("resource:") || u.startsWith("moz-extension:")) return null
                // tel:, mailto:, intent://, app esterne: al sistema
                try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(u))) } catch (e: Exception) {}
                return GeckoResult.fromValue(AllowOrDeny.DENY)
            }
        }
        session.progressDelegate = object : GeckoSession.ProgressDelegate {
            override fun onProgressChange(s: GeckoSession, p: Int) {
                progress.progress = p
                progress.visibility = if (p in 1..99) View.VISIBLE else View.GONE
            }
        }
        session.contentDelegate = object : GeckoSession.ContentDelegate {
            override fun onCrash(s: GeckoSession) = ricaricaDopoChiusura(true)
            override fun onKill(s: GeckoSession) = ricaricaDopoChiusura(false)
        }
        session.promptDelegate = Prompt()

        // Estensione interna: ponte fra content.js e l'archivio dell'app
        rt.webExtensionController.ensureBuiltIn("resource://android/assets/gecko/", ID_EST).accept({ ext ->
            if (ext == null) return@accept
            estensione = ext
            session.webExtensionController.setMessageDelegate(ext, Messaggi(), "cr")
            caricaIniziale()
        }, { e ->
            Diagnostica.aggiungi(this, "motore Firefox: estensione non caricata: ${e?.message}")
            Toast.makeText(this, "⚠ Motore Firefox: compilazione non disponibile (${e?.message})", Toast.LENGTH_LONG).show()
            caricaIniziale()
        })
    }

    private var caricato = false
    private fun caricaIniziale() {
        if (caricato) return
        caricato = true
        val url = intent.getStringExtra(EXTRA_URL)?.takeIf { it.startsWith("http") }
            ?: prefs.getString("ultimo", null) ?: "https://www.google.com"
        session.loadUri(url)
    }

    override fun onResume() {
        super.onResume()
        // Motore cambiato nel Profilo: si torna al browser con la WebView, sulla stessa pagina
        if (!motoreFirefox(this)) {
            startActivity(Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_APRI, urlAttuale.takeIf { it.startsWith("http") }))
            finish()
        }
    }

    override fun onDestroy() {
        try { session.close() } catch (e: Exception) {}
        super.onDestroy()
    }

    private fun ricaricaDopoChiusura(crash: Boolean) {
        Diagnostica.aggiungi(this, "motore Firefox: pagina ${if (crash) "andata in crash" else "chiusa per memoria"} · fase: ${JsBridge.ultimaFase}")
        JsBridge.segnalaCrash(this, urlAttuale, crash, 0, 1)
        Toast.makeText(this, "⚠ La pagina si è chiusa ed è stata ricaricata", Toast.LENGTH_LONG).show()
        try { session.close() } catch (e: Exception) {}
        recreate()
    }

    /* ------------------------------------------------------------------ */
    /*  Schermata: barra dell'indirizzo, pagina, barra in basso            */
    /* ------------------------------------------------------------------ */

    private fun costruisciSchermata() {
        val dp = resources.displayMetrics.density
        val radice = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.WHITE) }

        val alto = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding((6 * dp).toInt(), (6 * dp).toInt(), (6 * dp).toInt(), (6 * dp).toInt())
        }
        val indietro = Button(this).apply { text = "‹"; textSize = 20f; setOnClickListener { if (puoTornare) session.goBack() } }
        urlBar = EditText(this).apply {
            isSingleLine = true
            textSize = 14f
            hint = "Cerca o scrivi un indirizzo"
            imeOptions = EditorInfo.IME_ACTION_GO
            setOnEditorActionListener { _, _, _ -> vai(text.toString()); true }
        }
        val ricarica = Button(this).apply { text = "↻"; textSize = 18f; setOnClickListener { session.reload() } }
        val etichetta = Button(this).apply {
            text = "🦊"; textSize = 16f
            setOnClickListener {
                Toast.makeText(this@GeckoActivity, "Motore Firefox attivo. Si cambia dal Profilo (Motore del browser).", Toast.LENGTH_LONG).show()
            }
        }
        alto.addView(indietro, LinearLayout.LayoutParams((44 * dp).toInt(), ViewGroup.LayoutParams.WRAP_CONTENT))
        alto.addView(urlBar, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        alto.addView(ricarica, LinearLayout.LayoutParams((44 * dp).toInt(), ViewGroup.LayoutParams.WRAP_CONTENT))
        alto.addView(etichetta, LinearLayout.LayoutParams((44 * dp).toInt(), ViewGroup.LayoutParams.WRAP_CONTENT))

        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100; visibility = View.GONE }
        view = GeckoView(this)

        val basso = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding((8 * dp).toInt(), (6 * dp).toInt(), (8 * dp).toInt(), (8 * dp).toInt())
        }
        fun bottone(testo: String, colore: Int, azione: () -> Unit) = Button(this).apply {
            text = testo; isAllCaps = false; setTextColor(Color.WHITE); setBackgroundColor(colore); setOnClickListener { azione() }
        }
        val compila = bottone("⚡ Compila", 0xFF4F46E5.toInt()) { comando("run") }
        val stop = bottone("■", 0xFFDC2626.toInt()) { comando("stop") }
        val dati = bottone("Dati", 0xFF0F766E.toInt()) { comando("importa") }
        val profilo = bottone("Profilo", 0xFF334155.toInt()) { startActivity(Intent(this, ProfileActivity::class.java)) }
        val lp = { peso: Float -> LinearLayout.LayoutParams(0, (48 * dp).toInt(), peso).apply { marginEnd = (6 * dp).toInt() } }
        basso.addView(compila, lp(2f))
        basso.addView(stop, lp(0.7f))
        basso.addView(dati, lp(1f))
        basso.addView(profilo, lp(1f))

        radice.addView(alto, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        radice.addView(progress, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, (3 * dp).toInt()))
        radice.addView(view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        radice.addView(basso, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(radice)
    }

    private fun vai(testo: String) {
        val t = testo.trim()
        if (t.isEmpty()) return
        val url = when {
            t.startsWith("http://") || t.startsWith("https://") -> t
            t.contains('.') && !t.contains(' ') -> "https://$t"
            else -> "https://www.google.com/search?q=" + Uri.encode(t)
        }
        urlBar.clearFocus()
        session.loadUri(url)
    }

    private fun comando(cmd: String) {
        val p = porta
        if (p == null) {
            Toast.makeText(this, "Aspetta che la pagina finisca di caricarsi e riprova", Toast.LENGTH_SHORT).show()
            return
        }
        try { p.postMessage(JSONObject().put("cmd", cmd)) } catch (e: Exception) {
            Toast.makeText(this, "Ricarica la pagina e riprova", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && puoTornare) { session.goBack(); return true }
        return super.onKeyDown(keyCode, event)
    }

    /* ------------------------------------------------------------------ */
    /*  Messaggi dal motore (content.js tramite ponte.js)                  */
    /* ------------------------------------------------------------------ */

    private inner class Messaggi : WebExtension.MessageDelegate {
        override fun onMessage(nativeApp: String, message: Any, sender: WebExtension.MessageSender): GeckoResult<Any>? {
            val m = message as? JSONObject ?: return null
            return when (m.optString("op")) {
                "get" -> {
                    val chiavi = m.optJSONArray("keys")
                    val testo = if (chiavi == null) Store.readAll(this@GeckoActivity) else Store.readKeys(this@GeckoActivity, chiavi.toString())
                    GeckoResult.fromValue(JSONObject().put("data", JSONObject(testo.ifBlank { "{}" })))
                }
                "set" -> {
                    val ok = Store.setPartial(this@GeckoActivity, (m.optJSONObject("data") ?: JSONObject()).toString())
                    GeckoResult.fromValue(JSONObject().put("ok", ok))
                }
                "remove" -> {
                    Store.removeKeys(this@GeckoActivity, (m.optJSONArray("keys") ?: JSONArray()).toString())
                    GeckoResult.fromValue(JSONObject().put("ok", true))
                }
                "fase" -> { JsBridge.ultimaFase = m.optString("t").take(160); JsBridge.faseQuando = System.currentTimeMillis(); GeckoResult.fromValue(JSONObject()) }
                "log" -> { Diagnostica.aggiungi(this@GeckoActivity, m.optString("t")); GeckoResult.fromValue(JSONObject()) }
                "problema" -> {
                    val t = m.optString("t")
                    Diagnostica.aggiungi(this@GeckoActivity, t)
                    runOnUiThread { Toast.makeText(this@GeckoActivity, "⚠ $t", Toast.LENGTH_LONG).show() }
                    GeckoResult.fromValue(JSONObject())
                }
                "segnala" -> { JsBridge.invia(this@GeckoActivity, m.optString("url"), m.optString("dati")); GeckoResult.fromValue(JSONObject()) }
                else -> GeckoResult.fromValue(JSONObject())
            }
        }

        override fun onConnect(port: WebExtension.Port) {
            porta = port
            port.setDelegate(object : WebExtension.PortDelegate {
                override fun onPortMessage(message: Any, p: WebExtension.Port) {}
                override fun onDisconnect(p: WebExtension.Port) { if (porta === p) porta = null }
            })
            try {
                val v = packageManager.getPackageInfo(packageName, 0).versionName ?: ""
                port.postMessage(JSONObject().put("versione", v))
            } catch (e: Exception) {}
        }
    }

    /* ------------------------------------------------------------------ */
    /*  Finestre della pagina: tendine, conferme, scelta dei file          */
    /* ------------------------------------------------------------------ */

    private inner class Prompt : GeckoSession.PromptDelegate {
        override fun onAlertPrompt(s: GeckoSession, prompt: GeckoSession.PromptDelegate.AlertPrompt): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            val r = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
            AlertDialog.Builder(this@GeckoActivity).setTitle(prompt.title).setMessage(prompt.message)
                .setPositiveButton("OK") { _, _ -> r.complete(prompt.dismiss()) }
                .setOnCancelListener { r.complete(prompt.dismiss()) }.show()
            return r
        }

        override fun onButtonPrompt(s: GeckoSession, prompt: GeckoSession.PromptDelegate.ButtonPrompt): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            val r = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
            AlertDialog.Builder(this@GeckoActivity).setTitle(prompt.title).setMessage(prompt.message)
                .setPositiveButton("OK") { _, _ -> r.complete(prompt.confirm(GeckoSession.PromptDelegate.ButtonPrompt.Type.POSITIVE)) }
                .setNegativeButton("Annulla") { _, _ -> r.complete(prompt.confirm(GeckoSession.PromptDelegate.ButtonPrompt.Type.NEGATIVE)) }
                .setOnCancelListener { r.complete(prompt.dismiss()) }.show()
            return r
        }

        override fun onTextPrompt(s: GeckoSession, prompt: GeckoSession.PromptDelegate.TextPrompt): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            val r = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
            val campo = EditText(this@GeckoActivity).apply { setText(prompt.defaultValue ?: "") }
            AlertDialog.Builder(this@GeckoActivity).setTitle(prompt.title).setMessage(prompt.message).setView(campo)
                .setPositiveButton("OK") { _, _ -> r.complete(prompt.confirm(campo.text.toString())) }
                .setNegativeButton("Annulla") { _, _ -> r.complete(prompt.dismiss()) }
                .setOnCancelListener { r.complete(prompt.dismiss()) }.show()
            return r
        }

        /** Tendine <select> della pagina: senza questo, toccarle non farebbe nulla. */
        override fun onChoicePrompt(s: GeckoSession, prompt: GeckoSession.PromptDelegate.ChoicePrompt): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            val r = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
            var fatto = false
            val voci = mutableListOf<GeckoSession.PromptDelegate.ChoicePrompt.Choice>()
            fun raccogli(lista: Array<GeckoSession.PromptDelegate.ChoicePrompt.Choice>) {
                for (c in lista) { if (c.items != null) raccogli(c.items!!) else if (!c.separator) voci.add(c) }
            }
            raccogli(prompt.choices)
            val testi = voci.map { it.label }.toTypedArray()
            val b = AlertDialog.Builder(this@GeckoActivity).setTitle(prompt.title)
            if (prompt.type == GeckoSession.PromptDelegate.ChoicePrompt.Type.MULTIPLE) {
                val scelti = voci.map { it.selected }.toBooleanArray()
                b.setMultiChoiceItems(testi, scelti) { _, i, v -> scelti[i] = v }
                    .setPositiveButton("OK") { _, _ -> fatto = true; r.complete(prompt.confirm(voci.filterIndexed { i, _ -> scelti[i] }.map { it.id }.toTypedArray())) }
            } else {
                b.setSingleChoiceItems(testi, voci.indexOfFirst { it.selected }) { d, i -> fatto = true; r.complete(prompt.confirm(voci[i].id)); d.dismiss() }
            }
            b.setOnCancelListener { if (!fatto) { fatto = true; r.complete(prompt.dismiss()) } }.show()
            return r
        }

        /** Scelta dei file (caricamento a mano del documento): le foto grandi si rimpiccioliscono. */
        override fun onFilePrompt(s: GeckoSession, prompt: GeckoSession.PromptDelegate.FilePrompt): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            val r = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
            fileInAttesa = prompt
            rispostaFile = r
            val i = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = prompt.mimeTypes?.firstOrNull()?.takeIf { it.contains('/') } ?: "*/*"
                if (prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            try { startActivityForResult(Intent.createChooser(i, "Scegli il file"), RICHIESTA_FILE) }
            catch (e: Exception) { r.complete(prompt.dismiss()); fileInAttesa = null; rispostaFile = null }
            return r
        }
    }

    @Deprecated("API classica, sufficiente qui")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != RICHIESTA_FILE) return
        val prompt = fileInAttesa ?: return
        val r = rispostaFile ?: return
        fileInAttesa = null; rispostaFile = null
        val scelti = mutableListOf<Uri>()
        if (resultCode == Activity.RESULT_OK && data != null) {
            data.clipData?.let { c -> for (k in 0 until c.itemCount) scelti.add(c.getItemAt(k).uri) }
            if (scelti.isEmpty()) data.data?.let { scelti.add(it) }
        }
        if (scelti.isEmpty()) { r.complete(prompt.dismiss()); return }
        Thread {
            val pronti = scelti.map { FotoUtil.copiaStabile(this, it, 1600) ?: it }
            runOnUiThread {
                r.complete(if (pronti.size == 1) prompt.confirm(this, pronti[0]) else prompt.confirm(this, pronti.toTypedArray()))
            }
        }.start()
    }
}
