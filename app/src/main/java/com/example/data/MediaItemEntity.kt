package com.example.data

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "media_items")
data class MediaItemEntity(
    @PrimaryKey(autoGenerate = true)
    val id: Long = 0L,
    val remoteId: Int? = null,
    val title: String,
    val category: String,
    val description: String,
    val posterKey: String? = null,
    val mediaType: String = MediaContentType.VIDEO.key,
    val duration: String = "",
    val releaseYear: Int = 2026,
    val views: Int = 0,
    val streamUrl: String? = null,
    val featured: Boolean = false,
    val createdAt: Long = System.currentTimeMillis()
)
