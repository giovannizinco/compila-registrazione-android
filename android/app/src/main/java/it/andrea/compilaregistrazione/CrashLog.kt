package it.andrea.compilaregistrazione

import android.content.Context

/**
 * Crash dell'app (non della pagina): Android la chiude e non c'è modo di mandare nulla in quel
 * momento. Si salva il tipo di errore e dove è successo (solo righe di codice, nessun dato del
 * profilo) e la segnalazione anonima parte alla riapertura successiva.
 */
object CrashLog {
    private const val FILE = "ultimo-crash.txt"
    @Volatile private var installato = false

    /** Messaggio dell'errore senza dati: per i JSON il messaggio include il testo letto, quindi si taglia. */
    private fun messaggioSicuro(ex: Throwable): String {
        val m = ex.message ?: return ""
        val corto = m.substringBefore(" of ").substringBefore(" at character").substringBefore("{").substringBefore("\"")
        return corto.take(80).replace(Regex("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+"), "…").replace(Regex("\\d{5,}"), "#")
    }

    fun installa(ctx: Context) {
        val app = ctx.applicationContext
        if (!installato) {
            installato = true
            val precedente = Thread.getDefaultUncaughtExceptionHandler()
            Thread.setDefaultUncaughtExceptionHandler { thread, e ->
                try {
                    val righe = generateSequence(e) { it.cause }.take(3).joinToString("\ncausa: ") { ex ->
                        ex.javaClass.name + ": " + messaggioSicuro(ex) + "\n" +
                            ex.stackTrace.take(14).joinToString("\n") { "  at ${it.className}.${it.methodName}:${it.lineNumber}" }
                    }
                    val rt = Runtime.getRuntime()
                    java.io.File(app.filesDir, FILE).writeText(
                        "thread ${thread.name} · memoria Java ${(rt.totalMemory() - rt.freeMemory()) / 1048576}/${rt.maxMemory() / 1048576} MB" +
                            " · ultima fase: ${JsBridge.ultimaFase}\n" + righe
                    )
                } catch (_: Throwable) {}
                precedente?.uncaughtException(thread, e)
            }
        }
        // crash della volta prima: si manda adesso (in un thread, la rete non va sul principale)
        val f = java.io.File(app.filesDir, FILE)
        if (f.exists()) Thread {
            try {
                val testo = f.readText().take(3500)
                f.delete()
                val prof = org.json.JSONObject(Store.readKeys(app, "[\"autofillProfile\"]")).optJSONObject("autofillProfile")
                if (prof != null && prof.has("segnalazioni") && !prof.optBoolean("segnalazioni", true)) return@Thread
                val versione = try { app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: "" } catch (e: Exception) { "" }
                val j = org.json.JSONObject()
                    .put("v", versione).put("dove", "app").put("quando", java.time.Instant.now().toString())
                    .put("tipo", "app in crash")
                    .put("riepilogo", testo.lineSequence().drop(1).firstOrNull() ?: "")
                    .put("dettagli", testo)
                    .put("telefono", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL + " · Android " + android.os.Build.VERSION.RELEASE)
                JsBridge.invia(app, JsBridge.MODULO, JsBridge.CAMPO + "=" + java.net.URLEncoder.encode(j.toString(1), "UTF-8"))
                Diagnostica.aggiungi(app, "inviata la segnalazione del crash precedente")
            } catch (e: Throwable) { Diagnostica.aggiungi(app, "segnalazione crash non inviata: ${e.message}") }
        }.start()
    }
}
