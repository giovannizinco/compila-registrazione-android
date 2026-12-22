package it.andrea.compilaregistrazione

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton

/** Pezzi di interfaccia condivisi fra il browser con la WebView e quello con Firefox. */
object Grafica {
    private const val MARCHIO = 0xFF4F46E5.toInt()
    private const val TESTO = 0xFF161A2B.toInt()
    private const val TENUE = 0xFF6B7088.toInt()

    fun dp(ctx: Context, v: Int) = (v * ctx.resources.displayMetrics.density).toInt()

    private fun fondo(colore: Int, raggio: Float, bordo: Int = 0, coloreBordo: Int = 0) = GradientDrawable().apply {
        setColor(colore); cornerRadius = raggio
        if (bordo > 0) setStroke(bordo, coloreBordo)
    }

    /** Colore fisso per sito (stesso host = stesso colore), per riconoscere le schede a colpo d'occhio. */
    private fun coloreHost(host: String): Int {
        val tavolozza = intArrayOf(0xFF4F46E5.toInt(), 0xFF7C3AED.toInt(), 0xFF0EA5E9.toInt(), 0xFF059669.toInt(),
            0xFFD97706.toInt(), 0xFFDC2626.toInt(), 0xFFDB2777.toInt(), 0xFF0F766E.toInt())
        return tavolozza[Math.floorMod(host.hashCode(), tavolozza.size)]
    }

    data class Scheda(val titolo: String, val url: String?, val attiva: Boolean, val inPausa: Boolean)

    /**
     * Pannello delle schede che sale dal basso: una riga per scheda (iniziale colorata del sito,
     * titolo, indirizzo, «in pausa»), ✕ per chiuderla, e in cima le azioni.
     */
    fun pannelloSchede(
        ctx: Context, schede: List<Scheda>,
        apri: (Int) -> Unit, chiudi: (Int) -> Unit, nuova: () -> Unit, tieniSolo: () -> Unit, chiudiTutte: () -> Unit,
    ) {
        val d = BottomSheetDialog(ctx)
        val radice = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(ctx, 16), dp(ctx, 8), dp(ctx, 16), dp(ctx, 20))
        }
        // maniglia
        radice.addView(View(ctx).apply { background = fondo(0xFFD9DCE8.toInt(), dp(ctx, 3).toFloat()) },
            LinearLayout.LayoutParams(dp(ctx, 40), dp(ctx, 5)).apply { gravity = Gravity.CENTER_HORIZONTAL; bottomMargin = dp(ctx, 12) })

        val testa = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        testa.addView(TextView(ctx).apply {
            text = "Schede aperte"; textSize = 20f; setTypeface(typeface, Typeface.BOLD); setTextColor(TESTO)
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        testa.addView(TextView(ctx).apply {
            text = schede.size.toString(); textSize = 13f; setTypeface(typeface, Typeface.BOLD); setTextColor(MARCHIO)
            gravity = Gravity.CENTER; background = fondo(0xFFEEF0FF.toInt(), dp(ctx, 14).toFloat())
            setPadding(dp(ctx, 10), dp(ctx, 4), dp(ctx, 10), dp(ctx, 4))
        })
        radice.addView(testa)

        val azioni = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        fun azione(testo: String, principale: Boolean, fai: () -> Unit) = MaterialButton(ctx).apply {
            text = testo; isAllCaps = false; textSize = 13f; insetTop = 0; insetBottom = 0
            cornerRadius = dp(ctx, 14)
            if (principale) { setBackgroundColor(MARCHIO); setTextColor(Color.WHITE) }
            else { setBackgroundColor(0xFFEEF0FF.toInt()); setTextColor(0xFF4338CA.toInt()) }
            setOnClickListener { d.dismiss(); fai() }
        }
        val lpA = { LinearLayout.LayoutParams(0, dp(ctx, 44), 1f).apply { marginEnd = dp(ctx, 6) } }
        azioni.addView(azione("＋ Nuova", true, nuova), lpA())
        if (schede.size > 1) azioni.addView(azione("Solo questa", false, tieniSolo), lpA())
        azioni.addView(azione("Chiudi tutte", false, chiudiTutte), LinearLayout.LayoutParams(0, dp(ctx, 44), 1f))
        radice.addView(azioni, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(ctx, 12); bottomMargin = dp(ctx, 8)
        })

        val lista = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        schede.forEachIndexed { i, s ->
            val host = s.url?.let { Uri.parse(it).host?.removePrefix("www.") } ?: ""
            val riga = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(ctx, 12), dp(ctx, 10), dp(ctx, 6), dp(ctx, 10))
                background = if (s.attiva) fondo(0xFFF3F4FF.toInt(), dp(ctx, 16).toFloat(), dp(ctx, 2), MARCHIO)
                    else fondo(0xFFF6F7FB.toInt(), dp(ctx, 16).toFloat())
                isClickable = true
                setOnClickListener { d.dismiss(); apri(i) }
            }
            val iniziale = TextView(ctx).apply {
                text = (host.firstOrNull() ?: '•').uppercase()
                textSize = 16f; setTypeface(typeface, Typeface.BOLD); setTextColor(Color.WHITE); gravity = Gravity.CENTER
                background = fondo(if (host.isEmpty()) TENUE else coloreHost(host), dp(ctx, 20).toFloat())
                alpha = if (s.inPausa) 0.55f else 1f
            }
            riga.addView(iniziale, LinearLayout.LayoutParams(dp(ctx, 40), dp(ctx, 40)))
            val testi = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(ctx, 12), 0, dp(ctx, 6), 0) }
            testi.addView(TextView(ctx).apply {
                text = s.titolo.ifBlank { "Nuova scheda" }; textSize = 15f; setTextColor(TESTO); maxLines = 1
                ellipsize = android.text.TextUtils.TruncateAt.END
                if (s.attiva) setTypeface(typeface, Typeface.BOLD)
            })
            testi.addView(TextView(ctx).apply {
                text = buildString {
                    append(host.ifBlank { "pagina vuota" })
                    if (s.attiva) append("  ·  aperta ora") else if (s.inPausa) append("  ·  in pausa")
                }
                textSize = 12f; setTextColor(if (s.attiva) MARCHIO else TENUE); maxLines = 1
            })
            riga.addView(testi, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            riga.addView(ImageButton(ctx).apply {
                setImageResource(android.R.drawable.ic_menu_close_clear_cancel)
                setColorFilter(TENUE)
                background = null
                contentDescription = "Chiudi scheda"
                setOnClickListener { d.dismiss(); chiudi(i) }
            }, LinearLayout.LayoutParams(dp(ctx, 44), dp(ctx, 44)))
            lista.addView(riga, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = dp(ctx, 8)
            })
        }
        radice.addView(ScrollView(ctx).apply { addView(lista) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        d.setContentView(FrameLayout(ctx).apply { addView(radice) })
        d.show()
    }

    /** Il pulsante ■ si vede solo mentre il motore lavora, con una piccola animazione. */
    fun mostraStop(stop: View, visibile: Boolean) {
        if (visibile == (stop.visibility == View.VISIBLE)) return
        if (visibile) {
            stop.alpha = 0f; stop.scaleX = 0.6f; stop.scaleY = 0.6f; stop.visibility = View.VISIBLE
            stop.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(160).start()
        } else {
            stop.animate().alpha(0f).scaleX(0.6f).scaleY(0.6f).setDuration(140).withEndAction { stop.visibility = View.GONE }.start()
        }
    }
}
