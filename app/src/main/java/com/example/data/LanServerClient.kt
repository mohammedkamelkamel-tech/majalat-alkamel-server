package com.example.data

import com.squareup.moshi.JsonClass
import com.squareup.moshi.Moshi
import com.squareup.moshi.kotlin.reflect.KotlinJsonAdapterFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

@JsonClass(generateAdapter = true)
data class RemoteItemsResponse(
    val items: List<RemoteMediaItem> = emptyList()
)

@JsonClass(generateAdapter = true)
data class RemoteMediaItem(
    val id: Int,
    val title: String,
    val category: String,
    val description: String = "",
    val posterUrl: String? = null,
    val mediaType: String = "video",
    val duration: String = "",
    val releaseYear: Int = 2026,
    val views: Int = 0,
    val featured: Boolean = false,
    val streamUrl: String? = null
)

class LanServerClient {
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    private val moshi: Moshi = Moshi.Builder()
        .addLast(KotlinJsonAdapterFactory())
        .build()

    private val responseAdapter = moshi.adapter(RemoteItemsResponse::class.java)

    suspend fun fetchCatalog(baseUrl: String): Result<List<MediaItemEntity>> = withContext(Dispatchers.IO) {
        runCatching {
            val normalizedBase = validateLanBaseUrl(baseUrl)
            val request = Request.Builder()
                .url("$normalizedBase/api/items")
                .get()
                .build()

            httpClient.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    error("استجابة الخادم غير ناجحة (${response.code})")
                }
                val bodyString = response.body?.string().orEmpty()
                val parsed = responseAdapter.fromJson(bodyString)
                    ?: error("تعذر قراءة بيانات الخادم")

                parsed.items.map { item ->
                    val absolutePoster = item.posterUrl?.let { path ->
                        if (path.startsWith("http://") || path.startsWith("https://")) path
                        else "$normalizedBase$path"
                    }
                    val absoluteStream = item.streamUrl?.let { path ->
                        if (path.startsWith("http://") || path.startsWith("https://")) path
                        else "$normalizedBase$path"
                    }
                    MediaItemEntity(
                        remoteId = item.id,
                        title = item.title,
                        category = item.category,
                        description = item.description,
                        posterKey = absolutePoster,
                        mediaType = item.mediaType,
                        duration = item.duration,
                        releaseYear = item.releaseYear,
                        views = item.views,
                        streamUrl = absoluteStream,
                        featured = item.featured
                    )
                }
            }
        }
    }

    suspend fun reportRemoteView(baseUrl: String, remoteId: Int) = withContext(Dispatchers.IO) {
        runCatching {
            val normalizedBase = validateLanBaseUrl(baseUrl)
            val request = Request.Builder()
                .url("$normalizedBase/api/items/$remoteId/view")
                .post("".toRequestBody(null))
                .build()
            httpClient.newCall(request).execute().close()
        }
    }

    private fun validateLanBaseUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim().trimEnd('/')
        val parsed = trimmed.toHttpUrlOrNull()
            ?: error("يرجى إدخال عنوان خادم صحيح مثل http://192.168.1.10:8080")
        if (parsed.scheme != "http" && parsed.scheme != "https") {
            error("يُسمح فقط ببروتوكول HTTP أو HTTPS")
        }
        return trimmed
    }
}
