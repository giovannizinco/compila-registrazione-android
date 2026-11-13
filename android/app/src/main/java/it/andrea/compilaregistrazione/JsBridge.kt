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

    @JavascriptInterface
    fun setPartial(json: String) = Store.setPartial(ctx, json)

    @JavascriptInterface
    fun removeKeys(jsonArray: String) = Store.removeKeys(ctx, jsonArray)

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
        val s = Store.readAll(ctx)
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
        Store.setPartial(ctx, buffer.toString())
        buffer.setLength(0)
        true
    } catch (e: Exception) {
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

    /** Solo registro, senza avviso a schermo. */
    @JavascriptInterface
    fun log(msg: String) = Diagnostica.aggiungi(ctx, msg)
}
