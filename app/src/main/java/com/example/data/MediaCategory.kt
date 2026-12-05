package com.example.data

enum class MediaCategory(val arabicTitle: String) {
    ALL("الكل"),
    MOVIES("أفلام"),
    SERIES("مسلسلات"),
    SPORTS("رياضة ومباريات"),
    SOFTWARE("برامج وألعاب"),
    AUDIO("صوتيات وإسلاميات"),
    ARTICLES("مقالات وتقارير");

    companion object {
        val contentCategories: List<MediaCategory> = entries.filter { it != ALL }

        fun fromArabic(label: String): MediaCategory {
            return entries.firstOrNull { it.arabicTitle == label } ?: ARTICLES
        }
    }
}

enum class MediaContentType(val key: String, val arabicLabel: String) {
    VIDEO("video", "فيديو"),
    AUDIO("audio", "صوتيات"),
    ARTICLE("article", "مقال وتقرير"),
    SOFTWARE("software", "برنامج / لعبة"),
    ARCHIVE("archive", "ملف مضغوط / تحميل");

    val isDownloadableOnly: Boolean
        get() = this == SOFTWARE || this == ARCHIVE

    companion object {
        fun fromKey(key: String): MediaContentType {
            return entries.firstOrNull { it.key.equals(key, ignoreCase = true) } ?: VIDEO
        }
    }
}
