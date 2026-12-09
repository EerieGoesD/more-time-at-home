package com.eeriegoesd.moretimeathome

import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.print.PrintAttributes
import android.print.PrintManager
import android.view.View
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.max

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // The last theme the page asked for, so a light-mode user does not get a
    // dark flash behind the bars while the page loads.
    applyBars(prefs().getBoolean(KEY_LIGHT, false))
    super.onCreate(savedInstanceState)

    // Edge to edge, the page would lie under the status bar, the camera
    // cut-out and the navigation bar. Padding the content by those insets
    // keeps the whole page in the clear area, and the strips themselves show
    // the window background, which applyBars paints in the page's own
    // colour, so the app is one piece from edge to edge. The keyboard is in
    // the same sum, so the page shrinks above it instead of being covered.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, max(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
  }

  // Called from Rust (set_window_theme) through JNI whenever the page's theme
  // changes, and once at start-up. Listed in proguard-rules.pro so a release
  // build keeps it under this name.
  fun setAppTheme(light: Boolean) {
    runOnUiThread {
      prefs().edit().putBoolean(KEY_LIGHT, light).apply()
      applyBars(light)
    }
  }

  // Called from Rust (open_file) through JNI: hands the calendar file the
  // user just saved to the phone's calendar app, with leave to read it. With
  // no app that takes it, nothing happens; the file is saved either way.
  fun viewFile(uri: String, mime: String) {
    runOnUiThread {
      try {
        startActivity(
          Intent(Intent.ACTION_VIEW)
            .setDataAndType(Uri.parse(uri), mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        )
      } catch (e: Exception) {
        // No calendar app on this phone.
      }
    }
  }

  // Called from Rust (print_page) through JNI: the phone's own print box,
  // which also has Save as PDF, on the page as its print rules lay it out.
  fun printPage(view: WebView) {
    runOnUiThread {
      try {
        val manager = getSystemService(PRINT_SERVICE) as PrintManager
        manager.print(
          PRINT_JOB,
          view.createPrintDocumentAdapter(PRINT_JOB),
          PrintAttributes.Builder().build()
        )
      } catch (e: Exception) {
        // No print service on this phone.
      }
    }
  }

  // Dark icons on the light theme, light icons on the dark one, and the strips
  // behind them in the page's colour. Without this the icons follow the
  // PHONE's theme, and a light phone running the dark app shows dark icons on
  // a dark strip: no clock, no battery.
  private fun applyBars(light: Boolean) {
    val style = if (light) {
      SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
    } else {
      SystemBarStyle.dark(Color.TRANSPARENT)
    }
    enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
    window.setBackgroundDrawable(ColorDrawable(if (light) PAGE_LIGHT else PAGE_DARK))
    // Three-button navigation otherwise gets a grey veil over the strip.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
  }

  private fun prefs() = getSharedPreferences("more_time_at_home", MODE_PRIVATE)

  companion object {
    private const val KEY_LIGHT = "light_theme"
    private const val PRINT_JOB = "More Time at Home"

    // --bg in src/App.css, dark and light: the header and the footer sit on
    // it. Keep the two in step.
    private val PAGE_DARK = Color.parseColor("#111113")
    private val PAGE_LIGHT = Color.parseColor("#f2f2f7")
  }
}
