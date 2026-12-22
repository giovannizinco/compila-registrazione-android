package it.andrea.compilaregistrazione

import android.content.Context
import org.json.JSONObject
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

    /* ---------------- Esportazione CSV / JSON ----------------
     * Una WebView non sa scaricare i file creati al volo (blob:), quindi il testo arriva qui
     * a pezzi, si scrive nella cache e si apre "Condividi": Download, Drive, WhatsApp, email… */
    private val fileBuffer = StringBuilder()

    @JavascriptInterface
    fun fileInizio() { fileBuffer.setLength(0) }

    @JavascriptInterface
    fun filePezzo(pezzo: String) { fileBuffer.append(pezzo) }

    @JavascriptInterface
    fun fileCondividi(nome: String, mime: String): Boolean = try {
        val dir = java.io.File(ctx.cacheDir, "esportazioni").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }   // niente copie vecchie con le password in giro
        val pulito = nome.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "esportazione.txt" }
        val f = java.io.File(dir, pulito)
        f.writeText(fileBuffer.toString(), Charsets.UTF_8)
        fileBuffer.setLength(0)
        val uri = androidx.core.content.FileProvider.getUriForFile(ctx, ctx.packageName + ".caricamenti", f)
        val invio = android.content.Intent(android.content.Intent.ACTION_SEND)
            .setType(mime)
            .putExtra(android.content.Intent.EXTRA_STREAM, uri)
            .putExtra(android.content.Intent.EXTRA_SUBJECT, pulito)
            .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
        invio.clipData = android.content.ClipData.newRawUri(pulito, uri)
        val scelta = android.content.Intent.createChooser(invio, "Salva o invia $pulito")
        if (ctx !is android.app.Activity) scelta.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        main.post { ctx.startActivity(scelta) }
        true
    } catch (e: Exception) {
        Diagnostica.aggiungi(ctx, "esportazione non riuscita: ${e.message}")
        false
    }

    /** Segnalazione anonima degli errori: POST al Modulo Google (solo quell'indirizzo), in background. */
    @JavascriptInterface
    fun inviaSegnalazione(url: String, dati: String) = invia(ctx, url, dati)

    /* ---------------- Foto del documento a pezzi ----------------
     * La pagina riceve la foto a blocchi di base64 e li converte uno alla volta in byte: mai
     * l'intera foto (5 MB di testo) in memoria nella pagina, che sul telefono si chiudeva. */
    private var docB64: String? = null

    /** Prepara la foto ("fronte"/"retro"): restituisce {name,type,len} o "" se non c'è. */
    @JavascriptInterface
    fun docInizio(lato: String): String = try {
        val docs = JSONObject(Store.readKeys(ctx, "[\"autofillDocs\"]")).optJSONObject("autofillDocs")
        // "id:fronte" = foto di un documento non attivo (archivio), scelto perché il sito non accetta l'attivo
        val d = if (lato.contains(':')) docs?.optJSONObject("archivio")?.optJSONObject(lato.substringBefore(':'))?.optJSONObject(lato.substringAfter(':'))
            else docs?.optJSONObject(lato)
        val url = d?.optString("dataUrl").orEmpty()
        val virgola = url.indexOf(',')
        if (d == null || virgola < 0) { docB64 = null; "" } else {
            val mime = Regex("^data:([^;,]+)").find(url)?.groupValues?.get(1) ?: d.optString("type", "application/octet-stream")
            var b64 = url.substring(virgola + 1).replace(Regex("\\s"), "")
            var nome = d.optString("name", "documento")
            var tipo = mime
            // Foto grandi (anche quelle salvate prima della 1.9.97): rimpicciolite qui, così il sito
            // non deve decodificare 12+ megapixel nella pagina, che sul telefono la faceva chiudere
            if (tipo.startsWith("image/") && !tipo.contains("svg")) {
                piccola(b64)?.let { b64 = it; tipo = "image/jpeg"; nome = nome.substringBeforeLast('.') + ".jpg" }
            }
            docB64 = b64
            JSONObject().put("name", nome).put("type", tipo).put("len", b64.length).toString()
        }
    } catch (e: Throwable) { docB64 = null; "" }

    /** Base64 di una JPEG con lato massimo 1600 px, o null se la foto è già piccola o illeggibile. */
    private fun piccola(b64: String): String? = try {
        val byte = android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
        val misure = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(byte, 0, byte.size, misure)
        val lato = maxOf(misure.outWidth, misure.outHeight)
        val MAX = 1600
        if (lato <= 0 || (lato <= MAX && byte.size < 900_000)) null else {
            var campione = 1
            while (lato / (campione * 2) >= MAX) campione *= 2
            val bmp0 = android.graphics.BitmapFactory.decodeByteArray(byte, 0, byte.size,
                android.graphics.BitmapFactory.Options().apply { inSampleSize = campione })
                ?: throw IllegalStateException("immagine non leggibile")
            val gradi = try {
                when (android.media.ExifInterface(java.io.ByteArrayInputStream(byte))
                    .getAttributeInt(android.media.ExifInterface.TAG_ORIENTATION, 1)) {
                    android.media.ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                    android.media.ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                    android.media.ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                    else -> 0f
                }
            } catch (e: Exception) { 0f }
            val scala = MAX.toFloat() / maxOf(bmp0.width, bmp0.height)
            val m = android.graphics.Matrix().apply { if (scala < 1f) postScale(scala, scala); if (gradi != 0f) postRotate(gradi) }
            val bmp = android.graphics.Bitmap.createBitmap(bmp0, 0, 0, bmp0.width, bmp0.height, m, true)
            if (bmp !== bmp0) bmp0.recycle()
            val out = java.io.ByteArrayOutputStream()
            bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 85, out)
            bmp.recycle()
            Diagnostica.aggiungi(ctx, "foto del documento rimpicciolita: lato $lato → $MAX px, ${byte.size / 1024} → ${out.size() / 1024} KB")
            android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
        }
    } catch (e: Throwable) {
        Diagnostica.aggiungi(ctx, "foto del documento non rimpicciolita: ${e.message}")
        null
    }

    @JavascriptInterface
    fun docPezzo(inizio: Int, lunghezza: Int): String {
        val b = docB64 ?: return ""
        if (inizio >= b.length) return ""
        return b.substring(inizio, minOf(b.length, inizio + lunghezza))
    }

    @JavascriptInterface
    fun docFine() { docB64 = null }

    /** Ultima cosa che il motore stava facendo (solo il nome del passo/campo, mai valori). */
    @JavascriptInterface
    fun fase(testo: String) {
        ultimaFase = testo.take(160)
        faseQuando = System.currentTimeMillis()
        notificaAttivita(testo)
    }

    companion object {
        const val MODULO = "https://docs.google.com/forms/d/e/1FAIpQLSfx9i6lONH9fx8qt038QzgxjsN5A6qmFDHGlWaAsGiQcV5T4g/formResponse"
        const val CAMPO = "entry.1781565148"
        @Volatile var ultimaFase: String = ""
        @Volatile var faseQuando: Long = 0L
        /** Avvisato quando il motore inizia o finisce di compilare (per mostrare o nascondere ■). */
        @Volatile var alCambioAttivita: ((Boolean) -> Unit)? = null
        fun notificaAttivita(testo: String) {
            val cb = alCambioAttivita ?: return
            when {
                testo.startsWith("avvio compilazione") -> cb(true)
                testo.startsWith("fine compilazione") -> cb(false)
            }
        }

        fun invia(ctx: Context, url: String, dati: String) {
            if (!Regex("^https://docs\\.google\\.com/forms/d/e/[\\w-]+/formResponse$").matches(url)) return
            Thread {
                try {
                    val c = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                    c.requestMethod = "POST"
                    c.doOutput = true
                    c.connectTimeout = 10000
                    c.readTimeout = 10000
                    c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=utf-8")
                    c.outputStream.use { it.write(dati.toByteArray(Charsets.UTF_8)) }
                    c.responseCode
                    c.disconnect()
                } catch (e: Exception) { Diagnostica.aggiungi(ctx, "segnalazione non inviata: ${e.message}") }
            }.start()
        }

        /**
         * La pagina si è chiusa (crash o chiusura per memoria): segnalazione anonima con sito,
         * motivo, memoria del telefono, schede aperte e ultima fase del motore. Rispetta la
         * casella "Invia segnalazioni" del Profilo.
         */
        fun segnalaCrash(ctx: Context, url: String?, crash: Boolean, priorita: Int, schede: Int) {
            try {
                val prof = org.json.JSONObject(Store.readKeys(ctx, "[\"autofillProfile\"]")).optJSONObject("autofillProfile")
                if (prof != null && prof.has("segnalazioni") && !prof.optBoolean("segnalazioni", true)) return
                val u = android.net.Uri.parse(url ?: "")
                val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
                val mi = android.app.ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
                val versione = try { ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "" } catch (e: Exception) { "" }
                val j = org.json.JSONObject()
                    .put("v", versione)
                    .put("dove", "app")
                    .put("quando", java.time.Instant.now().toString())
                    .put("tipo", if (crash) "pagina in crash" else "pagina chiusa da Android (memoria)")
                    .put("pagina", (u.host ?: "") + (u.path ?: ""))
                    .put("riepilogo", "ultima fase: " + ultimaFase.ifBlank { "nessuna (motore fermo)" } +
                        if (faseQuando > 0) " · ${(System.currentTimeMillis() - faseQuando) / 1000}s prima" else "")
                    .put("priorita", priorita)
                    .put("schede", schede)
                    .put("memoriaLiberaMB", mi.availMem / 1048576)
                    .put("memoriaTotaleMB", mi.totalMem / 1048576)
                    .put("memoriaBassa", mi.lowMemory)
                    .put("telefono", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL + " · Android " + android.os.Build.VERSION.RELEASE)
                    .put("webview", try { android.webkit.WebView.getCurrentWebViewPackage()?.versionName ?: "" } catch (e: Exception) { "" })
                invia(ctx, MODULO, CAMPO + "=" + java.net.URLEncoder.encode(j.toString(1), "UTF-8"))
            } catch (e: Exception) { Diagnostica.aggiungi(ctx, "segnalazione crash non inviata: ${e.message}") }
        }
    }

    /** Copia negli appunti di Android (nella WebView del Profilo la copia "web" può essere bloccata). */
    @JavascriptInterface
    fun copia(testo: String): Boolean = try {
        val cm = ctx.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        main.post { cm.setPrimaryClip(android.content.ClipData.newPlainText("Compila Registrazione", testo)) }
        true
    } catch (e: Exception) { false }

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
