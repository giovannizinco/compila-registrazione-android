package it.andrea.compilaregistrazione

import android.content.Context
import android.net.Uri

/** Copie stabili dei file scelti e foto rimpicciolite: usate dal browser e dal Profilo. */
object FotoUtil {
    fun copiaStabile(ctx: Context, sorgente: Uri, latoMax: Int = 2000): Uri? = try {
        val cartella = java.io.File(ctx.cacheDir, "caricamenti").apply { mkdirs() }
        // le copie di più di un giorno non servono più
        cartella.listFiles()?.forEach { if (System.currentTimeMillis() - it.lastModified() > 86_400_000L) it.delete() }
        var nome = "documento"
        ctx.contentResolver.query(sorgente, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0)?.let { nome = it }
        }
        nome = nome.replace(Regex("[^A-Za-z0-9._ ()-]"), "_").ifBlank { "documento" }
        val dest = java.io.File(java.io.File(cartella, System.currentTimeMillis().toString()).apply { mkdirs() }, nome)
        ctx.contentResolver.openInputStream(sorgente)?.use { input -> dest.outputStream().use { input.copyTo(it) } }
            ?: throw IllegalStateException("file non leggibile")
        val finale = rimpicciolisciFoto(ctx, dest, latoMax) ?: dest
        androidx.core.content.FileProvider.getUriForFile(ctx, "${ctx.packageName}.caricamenti", finale)
    } catch (e: Exception) {
        Diagnostica.aggiungi(ctx, "copia del file da caricare non riuscita: ${e.message}")
        null
    }

    /**
     * Foto della fotocamera (4000×3000, 10 MB): il sito la rielabora dentro la pagina e sul telefono
     * la pagina si chiude per memoria. Si consegna una copia JPEG con il lato lungo di 2000 px,
     * ancora perfettamente leggibile. PDF, file piccoli e immagini già piccole restano com'erano.
     */
    fun rimpicciolisciFoto(ctx: Context, file: java.io.File, latoMax: Int = 2000): java.io.File? = try {
        val nomeMin = file.name.lowercase()
        val immagine = nomeMin.endsWith(".jpg") || nomeMin.endsWith(".jpeg") || nomeMin.endsWith(".png") ||
            nomeMin.endsWith(".heic") || nomeMin.endsWith(".heif") || nomeMin.endsWith(".webp")
        if (!immagine || file.length() < 300_000L) null else {
            val misure = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            android.graphics.BitmapFactory.decodeFile(file.path, misure)
            val lato = maxOf(misure.outWidth, misure.outHeight)
            if (lato <= 0 || lato <= latoMax) null else {
                // decodifica già ridotta (potenze di 2), poi ridimensionamento fine
                var campione = 1
                while (lato / (campione * 2) >= latoMax) campione *= 2
                val opz = android.graphics.BitmapFactory.Options().apply { inSampleSize = campione }
                val bmp0 = android.graphics.BitmapFactory.decodeFile(file.path, opz) ?: throw IllegalStateException("immagine non leggibile")
                // rotazione EXIF (le foto del telefono spesso sono "di lato")
                val gradi = try {
                    when (android.media.ExifInterface(file.path).getAttributeInt(android.media.ExifInterface.TAG_ORIENTATION, 1)) {
                        android.media.ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                        android.media.ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                        android.media.ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                        else -> 0f
                    }
                } catch (e: Exception) { 0f }
                val scala = latoMax.toFloat() / maxOf(bmp0.width, bmp0.height)
                val m = android.graphics.Matrix().apply { if (scala < 1f) postScale(scala, scala); if (gradi != 0f) postRotate(gradi) }
                val bmp = android.graphics.Bitmap.createBitmap(bmp0, 0, 0, bmp0.width, bmp0.height, m, true)
                if (bmp !== bmp0) bmp0.recycle()
                val out = java.io.File(file.parentFile, file.nameWithoutExtension + ".jpg")
                out.outputStream().use { bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 88, it) }
                bmp.recycle()
                if (out != file) file.delete()
                Diagnostica.aggiungi(ctx, "foto rimpicciolita prima del caricamento: lato $lato → $latoMax px")
                out
            }
        }
    } catch (e: Throwable) {
        Diagnostica.aggiungi(ctx, "foto non rimpicciolita: ${e.message}")
        null
    }

}
