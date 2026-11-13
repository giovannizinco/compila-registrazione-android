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
            val f = file(ctx)
            if (!f.exists()) return "{}"
            return try {
                val text = f.readText()
                if (text.isBlank()) "{}" else text
            } catch (e: Exception) {
                "{}"
            }
        }
    }

    /** Unisce le chiavi passate a quelle già salvate (come chrome.storage.local.set). */
    fun setPartial(ctx: Context, json: String) {
        synchronized(lock) {
            val all = parse(readAll(ctx))
            val patch = try { JSONObject(json) } catch (e: Exception) { return }
            val keys = patch.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                all.put(k, patch.get(k))
            }
            write(ctx, all)
        }
    }

    fun removeKeys(ctx: Context, jsonArray: String) {
        synchronized(lock) {
            val all = parse(readAll(ctx))
            val keys = try { JSONArray(jsonArray) } catch (e: Exception) { return }
            for (i in 0 until keys.length()) all.remove(keys.optString(i))
            write(ctx, all)
        }
    }

    private fun parse(text: String): JSONObject =
        try { JSONObject(text) } catch (e: Exception) { JSONObject() }

    private fun write(ctx: Context, obj: JSONObject) {
        try {
            file(ctx).writeText(obj.toString())
        } catch (e: Exception) {
            // disco pieno o permessi: il salvataggio successivo riproverà
        }
    }
}
