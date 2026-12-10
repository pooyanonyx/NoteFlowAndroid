package app.noteflow.android

import android.content.Context
import android.graphics.Color
import android.os.Build
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Exposed to the page as window.NoteFlowNative. Only our own bundled page is ever loaded in the WebView
 * (other hosts are blocked, links open in the browser), so these methods are not reachable by web content.
 * JavascriptInterface methods run on a background thread: UI work is posted to the activity.
 */
class NativeBridge(
    private val host: MainActivity,
    private val incoming: IncomingFiles,
) {
    private class SaveJob(val token: String, val name: String, val file: File) {
        var out: OutputStream? = null
    }

    private val jobs = ConcurrentHashMap<String, SaveJob>()
    private val exportDir: File by lazy { File(host.cacheDir, "exports").apply { mkdirs() } }

    init {   // leftovers of an interrupted export
        runCatching { File(host.cacheDir, "exports").listFiles()?.forEach { it.delete() } }
    }

    /** The page has started and restored the last session: files that were waiting can be delivered. */
    @JavascriptInterface
    fun pageReady() = host.onPageReady()

    // ----------------------------------------------------------------- saving a file (export) in pieces
    @JavascriptInterface
    fun saveBegin(name: String, @Suppress("UNUSED_PARAMETER") mime: String): String {
        val token = UUID.randomUUID().toString()
        val job = SaveJob(token, cleanName(name), File(exportDir, "$token.part"))
        job.out = BufferedOutputStream(FileOutputStream(job.file), 64 * 1024)
        jobs[token] = job
        return token
    }

    @JavascriptInterface
    fun saveChunk(token: String, base64: String): Boolean {
        val job = jobs[token] ?: return false
        return try {
            job.out?.write(Base64.decode(base64, Base64.DEFAULT))
            true
        } catch (e: Exception) {
            Log.e(TAG, "saveChunk failed", e)
            saveAbort(token)
            false
        }
    }

    /** All pieces arrived: the system "Save as" screen opens. The answer comes back to NoteFlowAndroid._saveDone. */
    @JavascriptInterface
    fun saveEnd(token: String) {
        val job = jobs.remove(token) ?: return
        try {
            job.out?.flush(); job.out?.close()
        } catch (e: Exception) {
            Log.e(TAG, "saveEnd failed", e); job.file.delete(); host.reportSave(token, "error", job.name); return
        }
        host.requestSave(job.token, job.name, AcceptTypes.saveMimeFor(job.name), job.file)
    }

    @JavascriptInterface
    fun saveAbort(token: String) {
        jobs.remove(token)?.let { runCatching { it.out?.close() }; it.file.delete() }
    }

    // ----------------------------------------------------------------- everything else
    /** Called when the web app's theme changes: #rrggbb of the top bar (status and navigation bar follow it). */
    @JavascriptInterface
    fun setBarColor(hex: String) {
        val c = try { Color.parseColor(hex) } catch (_: Exception) { return }
        host.runOnUiThread { host.applyBars(c) }
    }

    @JavascriptInterface
    fun openExternal(url: String) = host.openExternal(url)

    /** The page has read the file (or gave up): forget it. */
    @JavascriptInterface
    fun releaseFile(id: String) = incoming.release(id)

    @JavascriptInterface
    fun appInfo(): String = JSONObject()
        .put("applicationId", host.packageName)
        .put("versionName", BuildConfig.VERSION_NAME)
        .put("versionCode", BuildConfig.VERSION_CODE)
        .put("sdk", Build.VERSION.SDK_INT)
        .put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
        .toString()

    @JavascriptInterface
    fun log(level: String, message: String) {
        val m = message.take(4000)
        when (level) {
            "error" -> Log.e(JS_TAG, m)
            "warn" -> Log.w(JS_TAG, m)
            else -> Log.i(JS_TAG, m)
        }
    }

    private fun cleanName(name: String): String {
        val n = name.substringAfterLast('/').substringAfterLast('\\').replace(Regex("[\\u0000-\\u001f]"), "").trim()
        return n.ifEmpty { "NoteFlow-file" }.take(120)
    }

    companion object {
        private const val TAG = "NoteFlowBridge"
        private const val JS_TAG = "NoteFlowJS"
    }
}
