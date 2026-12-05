package com.example.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import kotlinx.coroutines.flow.Flow

@Dao
interface MediaItemDao {
    @Query("SELECT * FROM media_items ORDER BY featured DESC, id DESC")
    fun observeAllItems(): Flow<List<MediaItemEntity>>

    @Query("SELECT COUNT(*) FROM media_items")
    suspend fun getCount(): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertAll(items: List<MediaItemEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertItem(item: MediaItemEntity): Long

    @Query("UPDATE media_items SET views = views + 1 WHERE id = :itemId")
    suspend fun incrementViews(itemId: Long)

    @Query("DELETE FROM media_items WHERE id = :itemId")
    suspend fun deleteById(itemId: Long)

    @Query("DELETE FROM media_items WHERE remoteId IS NOT NULL")
    suspend fun clearSyncedRemoteItems()
}
