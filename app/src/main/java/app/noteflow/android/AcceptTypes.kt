package app.noteflow.android

/** Turns an <input type=file accept="..."> list into MIME types for the system file picker. */
object AcceptTypes {
    private val EXT = mapOf(
        "pdf" to "application/pdf", "png" to "image/png", "jpg" to "image/jpeg", "jpeg" to "image/jpeg",
        "gif" to "image/gif", "webp" to "image/webp", "bmp" to "image/bmp", "json" to "application/json",
    )

    /**
     * Empty list = "show every file". That is the answer whenever an unknown extension is listed
     * (.nfws, .nfnote, .nfboard and the older .dn* ones have no MIME type: other apps store them as
     * application/octet-stream), so those files are always selectable.
     */
    fun mimeTypesFor(accept: Array<String>?): List<String> {
        if (accept == null) return emptyList()
        val out = LinkedHashSet<String>()
        for (raw in accept) for (part in raw.split(',')) {
            val a = part.trim().lowercase()
            if (a.isEmpty()) continue
            if (a.startsWith(".")) out.add(EXT[a.removePrefix(".")] ?: return emptyList())
            else if (a.contains('/')) out.add(a)
        }
        // application/zip on its own would hide .nfws files (they are not recognised as zip by other apps)
        if (out.contains("application/zip")) return emptyList()
        return out.toList()
    }

    /** MIME type used when saving. Unknown extensions use octet-stream so Android does not append ".zip" / ".json". */
    fun saveMimeFor(fileName: String): String = when (fileName.substringAfterLast('.', "").lowercase()) {
        "pdf" -> "application/pdf"
        "png" -> "image/png"
        else -> "application/octet-stream"
    }
}
