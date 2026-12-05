package com.example.data

import kotlinx.coroutines.flow.Flow

class MediaRepository(
    private val dao: MediaItemDao,
    private val lanClient: LanServerClient = LanServerClient()
) {
    val allItems: Flow<List<MediaItemEntity>> = dao.observeAllItems()

    suspend fun ensureSeedData() {
        if (dao.getCount() > 0) return
        dao.insertAll(defaultSeedItems())
    }

    suspend fun addItem(
        title: String,
        category: MediaCategory,
        mediaType: MediaContentType,
        description: String,
        duration: String,
        releaseYear: Int
    ) {
        dao.insertItem(
            MediaItemEntity(
                title = title.trim(),
                category = category.arabicTitle,
                description = description.trim(),
                posterKey = null,
                mediaType = mediaType.key,
                duration = duration.trim(),
                releaseYear = releaseYear,
                views = 0,
                featured = false
            )
        )
    }

    suspend fun recordView(item: MediaItemEntity, activeServerUrl: String?) {
        dao.incrementViews(item.id)
        if (item.remoteId != null && !activeServerUrl.isNullOrBlank()) {
            lanClient.reportRemoteView(activeServerUrl, item.remoteId)
        }
    }

    suspend fun deleteItem(id: Long) {
        dao.deleteById(id)
    }

    suspend fun syncFromLanServer(serverUrl: String): Result<Int> {
        val result = lanClient.fetchCatalog(serverUrl)
        return result.map { remoteItems ->
            dao.clearSyncedRemoteItems()
            if (remoteItems.isNotEmpty()) {
                dao.insertAll(remoteItems)
            }
            remoteItems.size
        }
    }

    private fun defaultSeedItems(): List<MediaItemEntity> = listOf(
        MediaItemEntity(
            title = "فانوس القلعة: حكاية من ليالي الشرق",
            category = MediaCategory.MOVIES.arabicTitle,
            description = "فيلم درامي تاريخي يروي قصة رحّالة يكتشف مخطوطة نادرة تقوده عبر أزقة مدينة قديمة مليئة بالأسرار والتحديات الإنسانية. يدعم التشغيل عبر خادم الشبكة المحلية مع التقديم والتأخير السلس.",
            posterKey = "cinema",
            mediaType = MediaContentType.VIDEO.key,
            duration = "01:54:00",
            releaseYear = 2025,
            views = 1284,
            featured = true
        ),
        MediaItemEntity(
            title = "ملخص قمة النهائي القاري — تحليل تكتيكي شامل",
            category = MediaCategory.SPORTS.arabicTitle,
            description = "تغطية مرئية كاملة لأبرز لحظات المباراة النهائية مع قراءة فنية دقيقة للخطط الهجومية والتحولات الدفاعية بدقة عالية عبر الشبكة المحلية.",
            posterKey = "sports",
            mediaType = MediaContentType.VIDEO.key,
            duration = "42:15",
            releaseYear = 2026,
            views = 3190,
            featured = true
        ),
        MediaItemEntity(
            title = "أفق الصحراء — الموسم الأول",
            category = MediaCategory.SERIES.arabicTitle,
            description = "مسلسل تشويق عربي متكامل الحلقات يتتبع مسيرة مهندسين في قلب الصحراء الكبرى لبناء أكبر محطة طاقة شمسية محلية وسط تحديات مناخية وتقنية.",
            posterKey = null,
            mediaType = MediaContentType.VIDEO.key,
            duration = "12 حلقة",
            releaseYear = 2026,
            views = 2450,
            featured = true
        ),
        MediaItemEntity(
            title = "تلاوة خاشعة من سورة الكهف — تسجيل نقي",
            category = MediaCategory.AUDIO.arabicTitle,
            description = "تسجيل صوتي فائق النقاء لتلاوة مباركة من سورة الكهف بجودة عالية مناسبة للاستماع عبر جميع أجهزة المنزل دون الحاجة للاتصال بالإنترنت.",
            posterKey = null,
            mediaType = MediaContentType.AUDIO.key,
            duration = "28:40",
            releaseYear = 2025,
            views = 4120,
            featured = true
        ),
        MediaItemEntity(
            title = "حزمة أدوات صيانة Windows الاحترافية 2026",
            category = MediaCategory.SOFTWARE.arabicTitle,
            description = "مجموعة مختارة من البرامج الخفيفة والآمنة لتحسين أداء نظام التشغيل وإدارة الشبكة المحلية وتسريع الإقلاع.",
            posterKey = null,
            mediaType = MediaContentType.SOFTWARE.key,
            duration = "480 MB",
            releaseYear = 2026,
            views = 876,
            featured = false
        ),
        MediaItemEntity(
            title = "كيف تبني مكتبة وسائط منزلية عبر HTTP Range Requests؟",
            category = MediaCategory.ARTICLES.arabicTitle,
            description = "تقرير تقني مفصّل يشرح آلية تشغيل خادم Node.js و Express مع قاعدة بيانات SQLite المدمجة (better-sqlite3) على المنفذ 8080 لتقديم الفيديو والمقالات لجميع الأجهزة في الشبكة المحلية بسرعة فائقة ودون استهلاك الإنترنت.",
            posterKey = null,
            mediaType = MediaContentType.ARTICLE.key,
            duration = "6 دقائق قراءة",
            releaseYear = 2026,
            views = 654,
            featured = false
        ),
        MediaItemEntity(
            title = "رحلة إلى جبال الأطلس — وثائقي الطبيعة",
            category = MediaCategory.MOVIES.arabicTitle,
            description = "وثائقي بصري مذهل يرصد الحياة البرية والقرى الجبلية العريقة بين قمم جبال الأطلس المغطاة بالثلوج.",
            posterKey = "cinema",
            mediaType = MediaContentType.VIDEO.key,
            duration = "58:20",
            releaseYear = 2025,
            views = 940,
            featured = false
        ),
        MediaItemEntity(
            title = "سلسلة السيرة النبوية — دروس وعبر معاصرة",
            category = MediaCategory.AUDIO.arabicTitle,
            description = "حلقات صوتية مركّزة تستعرض أبرز المواقف التربوية والقيادية في السيرة النبوية بأسلوب ميسّر وواضح لجميع أفراد الأسرة.",
            posterKey = null,
            mediaType = MediaContentType.AUDIO.key,
            duration = "15 حلقة",
            releaseYear = 2025,
            views = 1835,
            featured = false
        )
    )
}
