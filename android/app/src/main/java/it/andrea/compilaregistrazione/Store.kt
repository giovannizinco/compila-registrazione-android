package it.andrea.compilaregistrazione

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Archivio dei dati dell'app: un unico documento JSON su file, con le stesse chiavi che
 * l'estensione Chrome usa in chrome.storage.local ("autofillProfile", "autofillRegistrations",
 * "autofillDocs"). Tenerle identiche permette di esportare da un lato e importare dall'altro.
 *
 * Un file invece delle SharedPreferences perché le immagini del documento (fronte/retro) sono
 * salvate come data URL e possono pesare qualche megabyte.
 */
object Store {

    private const val FILE_NAME = "store.json"
    private val lock = Any()

    private fun file(ctx: Context): File = File(ctx.filesDir, FILE_NAME)

    fun readAll(ctx: Context): String {
        synchronized(lock) {
            return try { readStrict(ctx) } catch (e: Throwable) { "{}" }
        }
    }

    /**
     * Legge il file e verifica che sia JSON valido; se non si riesce a leggerlo lancia un errore.
     * Le scritture partono da qui: se la lettura fallisce (file rovinato, memoria esaurita) NON si
     * scrive, altrimenti il profilo verrebbe sostituito da un documento vuoto.
     */
    private fun readStrict(ctx: Context): String {
        val f = file(ctx)
        if (!f.exists()) {
            // ripiego: l'ultima copia buona, se la scrittura precedente si è interrotta
            val bak = File(ctx.filesDir, "$FILE_NAME.bak")
            if (!bak.exists()) return "{}"
            val t = bak.readText()
            return if (t.isBlank()) "{}" else t
        }
        val text = f.readText()
        return if (text.isBlank()) "{}" else text
    }

    private fun parseStrict(ctx: Context): JSONObject {
        val text = readStrict(ctx)
        return try {
            JSONObject(text)
        } catch (e: Exception) {
            // file rovinato: lo si mette da parte (così non si perde) e si riparte dall'ultima copia buona
            val f = file(ctx)
            try { f.copyTo(File(ctx.filesDir, "store-rovinato-${System.currentTimeMillis()}.json"), true) } catch (e2: Throwable) {}
            val bak = File(ctx.filesDir, "$FILE_NAME.bak")
            JSONObject(if (bak.exists()) bak.readText() else "{}")
        }
    }

    /**
     * Solo le chiavi chieste (come chrome.storage.local.get(['a','b'])): la pagina non deve ricevere
     * ogni volta anche le foto del documento, che pesano diversi MB e su telefoni con poca memoria
     * facevano chiudere la pagina (Zonagioco, ultimo step: si ripartiva da capo).
     */
    fun readKeys(ctx: Context, jsonArray: String): String {
        synchronized(lock) {
            return try {
                val keys = JSONArray(jsonArray)
                val all = JSONObject(readStrict(ctx))
                val out = JSONObject()
                for (i in 0 until keys.length()) {
                    val k = keys.optString(i)
                    if (all.has(k)) out.put(k, all.get(k))
                }
                out.toString()
            } catch (e: Throwable) { "{}" }
        }
    }

    /** Unisce le chiavi passate a quelle già salvate (come chrome.storage.local.set). */
    fun setPartial(ctx: Context, json: String): Boolean {
        synchronized(lock) {
            return try {
                val patch = JSONObject(json)
                val all = parseStrict(ctx)
                val keys = patch.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    all.put(k, patch.get(k))
                }
                write(ctx, all)
            } catch (e: Throwable) {
                false
            }
        }
    }

    fun removeKeys(ctx: Context, jsonArray: String): Boolean {
        synchronized(lock) {
            return try {
                val keys = JSONArray(jsonArray)
                val all = parseStrict(ctx)
                for (i in 0 until keys.length()) all.remove(keys.optString(i))
                write(ctx, all)
            } catch (e: Throwable) {
                false
            }
        }
    }

    /**
     * Scrittura "atomica": prima un file temporaneo, poi lo scambio. Se l'app viene chiusa a metà
     * resta intatto il file vecchio (o la copia .bak), mai un file tagliato.
     */
    private fun write(ctx: Context, obj: JSONObject): Boolean {
        val f = file(ctx)
        val tmp = File(ctx.filesDir, "$FILE_NAME.tmp")
        val bak = File(ctx.filesDir, "$FILE_NAME.bak")
        return try {
            tmp.writeText(obj.toString())
            if (f.exists()) { bak.delete(); f.renameTo(bak) }
            if (!tmp.renameTo(f)) { tmp.copyTo(f, true); tmp.delete() }
            true
        } catch (e: Throwable) {
            tmp.delete()
            if (!f.exists() && bak.exists()) bak.copyTo(f, true)
            false
        }
    }
}
