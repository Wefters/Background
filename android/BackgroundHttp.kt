package dev.wefter.bridge

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale

/** An answer from a server. */
class BackgroundResponse(
        val status: Int,
        val statusText: String,
        val url: String,
        val headers: Map<String, String>,
        val body: ByteArray
)

/** One HTTP request without cookies or a cache, which can be stopped from any thread. */
class BackgroundHttp(private val allowHttp: Boolean) {
    @Volatile private var connection: HttpURLConnection? = null
    @Volatile private var stopped = false

    /** Ends the request; [send] then throws. */
    fun stop() {
        stopped = true
        // Closing the socket can block, and the main thread must not do network work.
        connection?.let { Thread { it.disconnect() }.start() }
    }

    /**
     * Sends the request and reads the whole answer.
     *
     * @param redirect `follow`, `manual` (gives the redirect itself) or `error`.
     * @param private Header names in lower case that must not reach another host after a redirect.
     */
    fun send(
            url: String,
            method: String,
            headers: Map<String, String>,
            body: ByteArray?,
            timeoutMs: Long,
            redirect: String = "follow",
            private: Set<String> = emptySet()
    ): BackgroundResponse {
        val deadline = System.currentTimeMillis() + timeoutMs
        var target = URL(url)
        var verb = method
        var content = body
        var sent = headers
        for (hop in 0..MAX_REDIRECTS) {
            checkAllowed(target)
            val left = (deadline - System.currentTimeMillis()).coerceIn(1, Int.MAX_VALUE.toLong()).toInt()
            val http = target.openConnection() as HttpURLConnection
            connection = http
            try {
                if (stopped) throw IOException("The request was stopped.")
                http.instanceFollowRedirects = false
                http.useCaches = false
                http.connectTimeout = left
                http.readTimeout = left
                http.requestMethod = verb
                sent.forEach { (name, value) -> http.setRequestProperty(name, value) }
                content?.let {
                    http.doOutput = true
                    // With a fixed length, Android never sends the body a second time by itself.
                    http.setFixedLengthStreamingMode(it.size)
                    http.outputStream.use { out -> out.write(it) }
                }
                val status = http.responseCode
                val location = http.getHeaderField("Location")
                if (status in REDIRECTS && location != null && redirect != "manual") {
                    if (redirect == "error") throw IOException("The server redirected to another address.")
                    val next = URL(target, location)
                    if (next.host != target.host || next.port != target.port || next.protocol != target.protocol) {
                        sent = sent.filterKeys { it.lowercase() !in private && it.lowercase() !in ALWAYS_PRIVATE }
                    }
                    if ((status == 303 && verb != "HEAD") || (status in 301..302 && verb == "POST")) {
                        verb = "GET"
                        content = null
                        sent = sent.filterKeys { !it.lowercase().startsWith("content-") }
                    }
                    target = next
                    continue
                }
                val answer = LinkedHashMap<String, String>()
                for ((name, values) in http.headerFields) {
                    if (name != null && !name.startsWith("X-Android-")) answer[name.lowercase()] = values.joinToString(", ")
                }
                return BackgroundResponse(status, http.responseMessage.orEmpty(), target.toString(), answer, read(http, deadline))
            } finally {
                http.disconnect()
            }
        }
        throw IOException("The server redirected too many times.")
    }

    private fun checkAllowed(url: URL) {
        if (url.protocol != "https" && !(url.protocol == "http" && allowHttp)) {
            throw BackgroundAddressException("Only https addresses can be used in a release build: ${url.protocol}://${url.host}")
        }
    }

    private fun read(http: HttpURLConnection, deadline: Long): ByteArray {
        val input = http.errorStream ?: http.inputStream ?: return ByteArray(0)
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        input.use {
            while (true) {
                val count = it.read(buffer)
                if (count < 0) return out.toByteArray()
                out.write(buffer, 0, count)
                if (out.size() > MAX_BYTES) throw BackgroundAddressException("The answer is larger than 5 MB.")
                if (System.currentTimeMillis() > deadline) throw IOException("The server took too long to answer.")
            }
        }
    }

    companion object {
        private const val MAX_REDIRECTS = 5
        private const val MAX_BYTES = 5 * 1024 * 1024
        private val REDIRECTS = setOf(301, 302, 303, 307, 308)
        private val ALWAYS_PRIVATE = setOf("authorization", "cookie", "proxy-authorization")

        /** Whether another try may get a better answer. */
        fun isTemporary(status: Int) = status == 408 || status == 429 || status >= 500

        /** Reads `Retry-After`: seconds, or a date. */
        fun retryAfterMs(value: String?, now: Long = System.currentTimeMillis()): Long {
            if (value == null) return 0
            value.trim().toLongOrNull()?.let { return (it.coerceIn(0, 1_000_000) * 1000) }
            return try {
                val date = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US).parse(value.trim())
                ((date?.time ?: now) - now).coerceAtLeast(0)
            } catch (_: java.text.ParseException) {
                0
            }
        }
    }
}

/** A request that will fail the same way every time. */
class BackgroundAddressException(message: String) : IOException(message)
