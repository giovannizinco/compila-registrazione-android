package it.andrea.compilaregistrazione

import android.content.Context
import android.webkit.JavascriptInterface
import android.widget.Toast
import android.os.Handler
import android.os.Looper

/**
 * Oggetto esposto al JavaScript della WebView con il nome "CRBridge".
 * shim.js ci appoggia sopra le API chrome.storage / chrome.runtime che il motore si aspetta.
 */
class JsBridge(private val ctx: Context) {

    private val main = Handler(Looper.getMainLooper())
    private var comuniCache: String? = null

    @JavascriptInterface
    fun getAll(): String = Store.readAll(ctx)

    /** true se il salvataggio è andato a buon fine (shim.js lo usa per segnalare l'errore). */
    @JavascriptInterface
    fun setPartial(json: String): Boolean = Store.setPartial(ctx, json)

    @JavascriptInterface
    fun removeKeys(jsonArray: String): Boolean = Store.removeKeys(ctx, jsonArray)

    @JavascriptInterface
    fun appVersion(): String = try {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "1.0"
    } catch (e: Exception) { "1.0" }

    /** Tabella comuni → provincia (148 KB), letta una sola volta dagli asset. */
    @JavascriptInterface
    fun getComuni(): String {
        comuniCache?.let { return it }
        val text = try {
            ctx.assets.open("comuni.json").bufferedReader().use { it.readText() }
        } catch (e: Exception) { "null" }
        comuniCache = text
        return text
    }

    // ---- trasferimenti grandi (foto del documento): il ponte JS↔Java non regge più di ~1 MB
    //      per chiamata, quindi i dati viaggiano a pezzi da 64 KB. ----
    private var snapshot: String? = null
    private val buffer = StringBuilder()

    @JavascriptInterface
    fun snapshotBegin(): Int {
        val s = try { Store.readAll(ctx) } catch (e: Throwable) { "{}" }
        snapshot = s
        return s.length
    }

    /** Come snapshotBegin, ma con le sole chiavi chieste (lista JSON): niente foto se non servono. */
    @JavascriptInterface
    fun snapshotKeys(jsonArray: String): Int {
        val s = try { Store.readKeys(ctx, jsonArray) } catch (e: Throwable) { "{}" }
        snapshot = s
        return s.length
    }

    @JavascriptInterface
    fun snapshotChunk(start: Int, len: Int): String {
        val s = snapshot ?: return ""
        if (start >= s.length) return ""
        return s.substring(start, minOf(start + len, s.length))
    }

    @JavascriptInterface
    fun snapshotEnd() { snapshot = null }

    @JavascriptInterface
    fun writeBegin() { buffer.setLength(0) }

    @JavascriptInterface
    fun writeChunk(piece: String) { buffer.append(piece) }

    @JavascriptInterface
    fun writeCommit(): Boolean = try {
        val ok = Store.setPartial(ctx, buffer.toString())
        buffer.setLength(0)
        ok
    } catch (e: Throwable) {
        buffer.setLength(0)
        false
    }

    @JavascriptInterface
    fun toast(msg: String) {
        main.post { Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show() }
    }

    /** Problema segnalato dal motore: avviso a schermo e riga nel registro. */
    @JavascriptInterface
    fun reportProblem(msg: String) {
        Diagnostica.aggiungi(ctx, msg)
        main.post { Toast.makeText(ctx, "⚠ $msg", Toast.LENGTH_LONG).show() }
    }

    /** Apre un sito in una nuova scheda del browser dell'app (dalla lista "Da registrare"). */
    @JavascriptInterface
    fun apriSito(url: String) {
        if (!url.startsWith("https://") && !url.startsWith("http://")) return
        val i = android.content.Intent(ctx, MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_APRI, url)
            .addFlags(android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (ctx !is android.app.Activity) i.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        main.post { ctx.startActivity(i) }
    }

    /** Solo registro, senza avviso a schermo. */
    @JavascriptInterface
    fun log(msg: String) = Diagnostica.aggiungi(ctx, msg)
}
