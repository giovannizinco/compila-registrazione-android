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

    @JavascriptInterface
    fun toast(msg: String) {
        main.post { Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show() }
    }
}
