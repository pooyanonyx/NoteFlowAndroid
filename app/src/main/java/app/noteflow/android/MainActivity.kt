package app.noteflow.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.graphics.ColorUtils
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.util.concurrent.Executors

/**
 * The native shell around the NoteFlow web engine.
 *
 * It owns: the WebView, system bars / keyboard insets, the Back button, "Open with" and "Share" intents,
 * the file picker for <input type=file>, and the system "Save as" screen for every export.
 * Everything the user sees inside the workspace is the real NoteFlow app, so features and file formats
 * (.nfws .nfnote .nfboard, annotated PDFs) are identical to the web and desktop versions.
 */
class MainActivity : ComponentActivity() {

    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var incoming: IncomingFiles
    private lateinit var bridge: NativeBridge
    private lateinit var assetLoader: WebViewAssetLoader

    private val io = Executors.newSingleThreadExecutor()
    private val ui = Handler(Looper.getMainLooper())

    private var splashHold = true
    private var pageIsReady = false
    private val waiting = ArrayList<IncomingFile>()
    private var lastBackAt = 0L
    private var barColor = Color.parseColor(DEFAULT_BAR)

    private var pendingChooser: ValueCallback<Array<Uri>>? = null
    private var pendingSave: PendingSave? = null

    private class PendingSave(val token: String, val name: String, val file: File)
    private class SaveRequest(val name: String, val mime: String)

    private class CreateDocument : ActivityResultContract<SaveRequest, Uri?>() {
        override fun createIntent(context: Context, input: SaveRequest) =
            Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = input.mime
                putExtra(Intent.EXTRA_TITLE, input.name)
            }

        override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
            if (resultCode == Activity.RESULT_OK) intent?.data else null
    }

    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val cb = pendingChooser
        pendingChooser = null
        cb?.onReceiveValue(
            if (r.resultCode == Activity.RESULT_OK) WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data) else null
        )
    }

    private val saveLauncher = registerForActivityResult(CreateDocument()) { uri ->
        val job = pendingSave ?: return@registerForActivityResult
        pendingSave = null
        if (uri == null) {
            job.file.delete()
            reportSave(job.token, "cancelled", job.name)
            return@registerForActivityResult
        }
        io.execute {
            val ok = try {
                contentResolver.openOutputStream(uri, "wt")?.use { out ->
                    job.file.inputStream().use { it.copyTo(out, 64 * 1024) }
                } != null
            } catch (e: Exception) {
                Log.e(TAG, "writing the export failed", e); false
            }
            job.file.delete()
            reportSave(job.token, if (ok) "ok" else "error", if (ok) (displayName(uri) ?: job.name) else job.name)
        }
    }

    private val backCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            // 1) let the web app close a dialog / menu / search / text editing first
            web.evaluateJavascript(
                "(function(){try{return !!(window.NoteFlowAndroid&&window.NoteFlowAndroid.handleBack());}catch(e){return false;}})()"
            ) { handled ->
                if (handled == "true") return@evaluateJavascript
                // 2) nothing to close: press twice to leave (a single press is usually an accident while writing)
                val now = SystemClock.elapsedRealtime()
                if (now - lastBackAt < 2000) {
                    flushWeb()
                    finish()
                } else {
                    lastBackAt = now
                    Toast.makeText(this@MainActivity, R.string.press_back_again, Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    // ------------------------------------------------------------------------------------ lifecycle
    override fun onCreate(savedInstanceState: Bundle?) {
        val splash = installSplashScreen()
        super.onCreate(savedInstanceState)
        splash.setKeepOnScreenCondition { splashHold }
        ui.postDelayed({ splashHold = false }, SPLASH_MAX_MS)         // never keep the splash longer than this

        WindowCompat.setDecorFitsSystemWindows(window, false)
        incoming = IncomingFiles(contentResolver)
        bridge = NativeBridge(this, incoming)
        assetLoader = WebViewAssetLoader.Builder()
            .setDomain(HOST)
            .addPathHandler("/", NoteFlowPathHandler(this, incoming))
            .build()

        root = FrameLayout(this).apply { setBackgroundColor(barColor) }
        web = createWebView()
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        // The window is edge-to-edge: the status bar, the navigation bar and the keyboard take their space from the page.
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        applyBars(barColor)
        onBackPressedDispatcher.addCallback(this, backCallback)

        handleIntent(intent)
        web.loadUrl(START_URL)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onStart() { super.onStart(); web.onResume() }

    override fun onPause() {
        flushWeb()                       // the work is backed up on this device the moment the app leaves the screen
        super.onPause()
    }

    override fun onStop() { web.onPause(); super.onStop() }

    override fun onDestroy() {
        val w = web
        root.removeAllViews()
        // the last backup may still be finishing: give the page a moment before it is destroyed
        ui.postDelayed({ runCatching { w.destroy() } }, 1500)
        io.shutdown()
        super.onDestroy()
    }

    // ------------------------------------------------------------------------------------ WebView
    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(): WebView {
        val wv = WebView(this)
        wv.setBackgroundColor(barColor)
        wv.overScrollMode = WebView.OVER_SCROLL_NEVER
        wv.isVerticalScrollBarEnabled = false
        wv.isHorizontalScrollBarEnabled = false
        wv.isHapticFeedbackEnabled = false
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true                   // localStorage + IndexedDB: the automatic backup of the workspace
            allowFileAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(false)                      // NoteFlow does its own pinch zoom
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            useWideViewPort = true
            loadWithOverviewMode = false
            if (Build.VERSION.SDK_INT >= 26) safeBrowsingEnabled = false     // nothing is ever loaded from the web
            userAgentString = "$userAgentString NoteFlowAndroid/${BuildConfig.VERSION_NAME}"
            if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(this, false)      // NoteFlow has its own dark theme
            }
        }

        wv.addJavascriptInterface(bridge, "NoteFlowNative")

        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                assetLoader.shouldInterceptRequest(request.url)?.let { return it }
                val scheme = request.url.scheme
                // The app is offline by design: any other http(s) request is refused.
                return if (scheme == "http" || scheme == "https") blocked() else null
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == HOST) return false
                openExternal(request.url.toString())
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The WebView process died (out of memory on a huge PDF, for instance). Do not take the app down:
                // build a fresh WebView; the page restores the last automatic backup by itself.
                Log.e(TAG, "render process gone, crashed=${detail.didCrash()}")
                if (view !== web) return true
                pageIsReady = false
                root.removeView(web)
                runCatching { web.destroy() }
                web = createWebView()
                root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                web.loadUrl(START_URL)
                return true
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                params: WebChromeClient.FileChooserParams,
            ): Boolean {
                pendingChooser?.onReceiveValue(null)
                pendingChooser = filePathCallback
                val types = AcceptTypes.mimeTypesFor(params.acceptTypes)
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    if (types.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
                }
                return try {
                    fileChooser.launch(intent)
                    true
                } catch (e: ActivityNotFoundException) {
                    pendingChooser = null
                    filePathCallback.onReceiveValue(null)
                    false
                }
            }

            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) Log.d(JS_TAG, "${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }
        }
        return wv
    }

    private fun blocked() =
        WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    // ------------------------------------------------------------------------------------ called by the bridge
    /** The page finished starting: show it, and hand over files that arrived while it was starting. */
    fun onPageReady() = runOnUiThread {
        pageIsReady = true
        splashHold = false
        if (waiting.isNotEmpty()) {
            deliver(waiting.toList())
            waiting.clear()
        }
    }

    /** #rrggbb of the web app's top bar: status bar, navigation bar and the window behind follow it. */
    fun applyBars(color: Int) {
        barColor = color
        root.setBackgroundColor(color)
        web.setBackgroundColor(color)
        val light = ColorUtils.calculateLuminance(color) > 0.5
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
        if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
    }

    /** Opens the system "Save as" screen for an export the page has just sent in pieces. */
    fun requestSave(token: String, name: String, mime: String, file: File) = runOnUiThread {
        if (pendingSave != null) {
            file.delete(); reportSave(token, "error", name)
            return@runOnUiThread
        }
        pendingSave = PendingSave(token, name, file)
        try {
            saveLauncher.launch(SaveRequest(name, mime))
        } catch (e: ActivityNotFoundException) {
            pendingSave = null
            file.delete(); reportSave(token, "error", name)
        }
    }

    /** status: ok | cancelled | error */
    fun reportSave(token: String, status: String, name: String) = runOnUiThread {
        val q = { s: String -> JSONObject.quote(s) }
        web.evaluateJavascript("window.NoteFlowAndroid&&window.NoteFlowAndroid._saveDone(${q(token)},${q(status)},${q(name)})", null)
    }

    fun openExternal(url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme !in setOf("http", "https", "mailto")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) { /* no app can open it */ }
    }

    // ------------------------------------------------------------------------------------ helpers
    private fun handleIntent(i: Intent?) {
        val list = incoming.urisOf(i).mapNotNull { incoming.register(it, i?.type) }
        if (list.isEmpty()) return
        if (pageIsReady) deliver(list) else waiting.addAll(list)
    }

    private fun deliver(list: List<IncomingFile>) {
        web.evaluateJavascript(
            "window.NoteFlowAndroid&&window.NoteFlowAndroid.onIncoming(${IncomingFiles.toJson(list)})", null
        )
    }

    private fun flushWeb() {
        if (!::web.isInitialized) return
        web.evaluateJavascript("window.noteflow&&window.noteflow.flushAutosave&&window.noteflow.flushAutosave()", null)
    }

    private fun displayName(uri: Uri): String? = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    } catch (_: Exception) { null }

    companion object {
        private const val TAG = "NoteFlow"
        private const val JS_TAG = "NoteFlowJS"
        const val HOST = "appassets.androidplatform.net"
        const val START_URL = "https://$HOST/index.html"
        private const val DEFAULT_BAR = "#1F2937"
        private const val SPLASH_MAX_MS = 3500L
    }
}
