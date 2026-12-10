package app.noteflow.android

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.IntentCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** A file another app handed to NoteFlow (Open with / Share). The web page reads it through /__nf/file/<id>. */
data class IncomingFile(val id: String, val uri: Uri, val name: String, val mime: String, val size: Long) {
    fun toJson(): JSONObject = JSONObject()
        .put("id", id).put("name", name).put("mime", mime).put("size", size)
}

/** Registry of files waiting to be read by the web page. Ids are random, so another page/app cannot guess them. */
class IncomingFiles(private val resolver: ContentResolver) {
    private val files = ConcurrentHashMap<String, IncomingFile>()

    /** The content:// URIs carried by a VIEW / SEND / SEND_MULTIPLE intent. (file:// is refused on purpose.) */
    fun urisOf(intent: Intent?): List<Uri> {
        if (intent == null) return emptyList()
        val out = LinkedHashSet<Uri>()
        when (intent.action) {
            Intent.ACTION_VIEW -> intent.data?.let { out.add(it) }
            Intent.ACTION_SEND ->
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { out.add(it) }
            Intent.ACTION_SEND_MULTIPLE ->
                IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { out.addAll(it) }
            else -> return emptyList()
        }
        intent.clipData?.let { clip -> for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { out.add(it) } }
        return out.filter { it.scheme == ContentResolver.SCHEME_CONTENT }
    }

    fun register(uri: Uri, intentMime: String?): IncomingFile? {
        var name: String? = null
        var size = -1L
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val si = c.getColumnIndex(OpenableColumns.SIZE)
                    if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni)
                    if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
                }
            }
        } catch (_: Exception) { /* some providers refuse the query: the name is guessed below */ }
        val mime = (resolver.getType(uri) ?: intentMime ?: "application/octet-stream")
        val safeName = (name ?: uri.lastPathSegment ?: "file").substringAfterLast('/').ifBlank { "file" }
        val f = IncomingFile(UUID.randomUUID().toString(), uri, safeName, mime, size)
        files[f.id] = f
        return f
    }

    fun get(id: String): IncomingFile? = files[id]
    fun release(id: String) { files.remove(id) }
    fun open(id: String): InputStream? = files[id]?.let {
        try { resolver.openInputStream(it.uri) } catch (_: Exception) { null }
    }

    companion object {
        fun toJson(list: List<IncomingFile>): String = JSONArray().apply { list.forEach { put(it.toJson()) } }.toString()
    }
}
