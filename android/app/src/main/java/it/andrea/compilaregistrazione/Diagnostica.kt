package it.andrea.compilaregistrazione

import android.content.Context
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Registro dei problemi dell'app: errori di rete della WebView, errori JavaScript della pagina
 * e segnalazioni del motore. Resta in memoria per mostrarlo subito e su file per ritrovarlo
 * dopo aver chiuso l'app. Si legge tenendo premuto il pulsante ⚡.
 */
object Diagnostica {

    private const val MAX = 80
    private val righe = ArrayDeque<String>()
    private val orario = SimpleDateFormat("HH:mm:ss", Locale.ITALY)

    @Synchronized
    fun aggiungi(ctx: Context, testo: String) {
        val riga = "${orario.format(Date())}  $testo"
        righe.addLast(riga)
        while (righe.size > MAX) righe.removeFirst()
        try {
            val f = File(ctx.filesDir, "diagnostica.log")
            if (f.length() > 256 * 1024) f.writeText("")   // non deve crescere all'infinito
            f.appendText(riga + "\n")
        } catch (e: Exception) { /* il registro non deve mai far fallire nulla */ }
    }

    @Synchronized
    fun testo(): String =
        if (righe.isEmpty()) "Nessun problema registrato." else righe.joinToString("\n")

    @Synchronized
    fun svuota(ctx: Context) {
        righe.clear()
        try { File(ctx.filesDir, "diagnostica.log").writeText("") } catch (e: Exception) {}
    }
}
