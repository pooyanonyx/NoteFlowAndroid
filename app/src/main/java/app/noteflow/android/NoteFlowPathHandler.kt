package app.noteflow.android

import android.content.Context
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * Serves the bundled NoteFlow web engine (assets/noteflow) at https://appassets.androidplatform.net/ .
 *
 *  - Correct MIME types (the stock AssetsPathHandler serves *.mjs / *.wasm as octet-stream, which breaks
 *    ES-module workers and WebAssembly streaming used by pdf.js).
 *  - index.html gets the Android bridge script injected; web files themselves stay byte-identical to the
 *    web version, so a newer web build can simply be copied in (see scripts/sync-web.sh).
 *  - /__nf/bridge.js           -> assets/android/bridge.js
 *  - /__nf/file/<id>           -> a file another app shared / opened with NoteFlow (see IncomingFiles)
 *
 * The same rules are mirrored by tests/bridge/server.mjs, which the CI runs in a real Chromium.
 */
class NoteFlowPathHandler(
    private val context: Context,
    private val incoming: IncomingFiles,
) : WebViewAssetLoader.PathHandler {

    override fun handle(path: String): WebResourceResponse? {
        val p = path.trimStart('/').substringBefore('?').substringBefore('#').ifEmpty { "index.html" }
        if (p.contains("..") || p.contains('\\')) return status(403, "Forbidden")
        return when {
            p == "__nf/bridge.js" -> asset("android/bridge.js", "text/javascript")
            p.startsWith("__nf/file/") -> incomingFile(p.removePrefix("__nf/file/"))
            p == "index.html" -> indexHtml()
            else -> asset("noteflow/$p", mimeOf(p))
        }
    }

    private fun indexHtml(): WebResourceResponse {
        return try {
            var html = context.assets.open("noteflow/index.html").use { String(it.readBytes(), Charsets.UTF_8) }
            // 1) the bridge runs before any app script
            html = html.replaceFirst("<head>", "<head>\n<script src=\"/__nf/bridge.js\"></script>")
            // 2) tell the bridge when start() has finished (restoring the last session included)
            html = html.replace(START_CALL, START_CALL_HOOKED)
            response("text/html", html.toByteArray(Charsets.UTF_8))
        } catch (e: IOException) {
            status(404, "Not Found")
        }
    }

    private fun asset(name: String, mime: String): WebResourceResponse {
        return try {
            val stream = context.assets.open(name)          // streamed, never fully loaded into memory
            WebResourceResponse(mime, if (isText(mime)) "utf-8" else null, 200, "OK", HEADERS, stream)
        } catch (e: IOException) {
            status(404, "Not Found")
        }
    }

    private fun incomingFile(id: String): WebResourceResponse {
        val f = incoming.get(id) ?: return status(404, "Not Found")
        val stream = incoming.open(id) ?: return status(404, "Not Found")
        return WebResourceResponse(f.mime, null, 200, "OK", HEADERS, stream)
    }

    private fun response(mime: String, bytes: ByteArray) =
        WebResourceResponse(mime, "utf-8", 200, "OK", HEADERS, ByteArrayInputStream(bytes))

    private fun status(code: Int, reason: String) =
        WebResourceResponse("text/plain", "utf-8", code, reason, HEADERS, ByteArrayInputStream(ByteArray(0)))

    companion object {
        private val HEADERS = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff")
        const val START_CALL = "start().catch("
        const val START_CALL_HOOKED = "start().then(function () { if (window.__nfStarted) window.__nfStarted(); }).catch("

        private fun isText(mime: String) = mime.startsWith("text/") || mime.contains("json") || mime.contains("xml") || mime.contains("javascript")

        fun mimeOf(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "json", "map" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "wasm" -> "application/wasm"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "svg" -> "image/svg+xml"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "txt" -> "text/plain"
            else -> "application/octet-stream"          // .bcmap .pfb .icc ...
        }
    }
}
