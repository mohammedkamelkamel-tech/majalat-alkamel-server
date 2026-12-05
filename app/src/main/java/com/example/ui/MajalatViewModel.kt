package com.example.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.example.data.MediaCategory
import com.example.data.MediaContentType
import com.example.data.MediaItemEntity
import com.example.data.MediaRepository
import com.example.data.PreferencesRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class MajalatUiState(
    val isDarkTheme: Boolean = true,
    val selectedCategory: MediaCategory = MediaCategory.ALL,
    val searchQuery: String = "",
    val sortByViews: Boolean = false,
    val items: List<MediaItemEntity> = emptyList(),
    val latestItems: List<MediaItemEntity> = emptyList(),
    val mostViewedItems: List<MediaItemEntity> = emptyList(),
    val categoryCounts: Map<MediaCategory, Int> = emptyMap(),
    val totalItemCount: Int = 0,
    val totalViews: Int = 0,
    val selectedItem: MediaItemEntity? = null,
    val showAddDialog: Boolean = false,
    val showServerDialog: Boolean = false,
    val lanServerUrl: String = "http://192.168.1.10:8080",
    val isSyncing: Boolean = false,
    val statusMessage: String? = null
)

private data class FilterControls(
    val category: MediaCategory = MediaCategory.ALL,
    val query: String = "",
    val sortByViews: Boolean = false,
    val selectedItemId: Long? = null,
    val showAddDialog: Boolean = false,
    val showServerDialog: Boolean = false,
    val isSyncing: Boolean = false,
    val statusMessage: String? = null
)

class MajalatViewModel(
    private val repository: MediaRepository,
    private val preferences: PreferencesRepository
) : ViewModel() {

    private val controls = MutableStateFlow(FilterControls())

    val uiState: StateFlow<MajalatUiState> = combine(
        repository.allItems,
        preferences.isDarkTheme,
        preferences.lanServerUrl,
        controls
    ) { allItems, isDark, serverUrl, ctrl ->
        val counts = buildMap {
            put(MediaCategory.ALL, allItems.size)
            for (cat in MediaCategory.contentCategories) {
                put(cat, allItems.count { it.category == cat.arabicTitle })
            }
        }

        val latestShelf = allItems
            .sortedWith(compareByDescending<MediaItemEntity> { it.createdAt }.thenByDescending { it.id })
            .take(8)

        val mostViewedShelf = allItems
            .sortedWith(compareByDescending<MediaItemEntity> { it.views }.thenByDescending { it.id })
            .take(8)

        val normalizedQuery = ctrl.query.trim()
        val filtered = allItems
            .asSequence()
            .filter { item ->
                ctrl.category == MediaCategory.ALL || item.category == ctrl.category.arabicTitle
            }
            .filter { item ->
                if (normalizedQuery.isEmpty()) true
                else {
                    item.title.contains(normalizedQuery, ignoreCase = true) ||
                        item.description.contains(normalizedQuery, ignoreCase = true) ||
                        item.category.contains(normalizedQuery, ignoreCase = true)
                }
            }
            .let { seq ->
                if (ctrl.sortByViews) {
                    seq.sortedWith(compareByDescending<MediaItemEntity> { it.views }.thenByDescending { it.id })
                } else {
                    seq.sortedWith(compareByDescending<MediaItemEntity> { it.id })
                }
            }
            .toList()

        val selectedItem = ctrl.selectedItemId?.let { id -> allItems.firstOrNull { it.id == id } }

        MajalatUiState(
            isDarkTheme = isDark,
            selectedCategory = ctrl.category,
            searchQuery = ctrl.query,
            sortByViews = ctrl.sortByViews,
            items = filtered,
            latestItems = latestShelf,
            mostViewedItems = mostViewedShelf,
            categoryCounts = counts,
            totalItemCount = allItems.size,
            totalViews = allItems.sumOf { it.views },
            selectedItem = selectedItem,
            showAddDialog = ctrl.showAddDialog,
            showServerDialog = ctrl.showServerDialog,
            lanServerUrl = serverUrl,
            isSyncing = ctrl.isSyncing,
            statusMessage = ctrl.statusMessage
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = MajalatUiState()
    )

    init {
        viewModelScope.launch {
            repository.ensureSeedData()
        }
    }

    fun toggleTheme() {
        val nextDark = !uiState.value.isDarkTheme
        viewModelScope.launch {
            preferences.setDarkTheme(nextDark)
        }
    }

    fun selectCategory(category: MediaCategory) {
        controls.value = controls.value.copy(category = category)
    }

    fun updateSearchQuery(query: String) {
        controls.value = controls.value.copy(query = query)
    }

    fun toggleSortByViews() {
        controls.value = controls.value.copy(sortByViews = !controls.value.sortByViews)
    }

    fun openItem(item: MediaItemEntity) {
        controls.value = controls.value.copy(selectedItemId = item.id)
        val serverUrl = uiState.value.lanServerUrl
        viewModelScope.launch {
            repository.recordView(item, serverUrl)
        }
    }

    fun closeItem() {
        controls.value = controls.value.copy(selectedItemId = null)
    }

    fun openAddDialog() {
        controls.value = controls.value.copy(showAddDialog = true)
    }

    fun closeAddDialog() {
        controls.value = controls.value.copy(showAddDialog = false)
    }

    fun openServerDialog() {
        controls.value = controls.value.copy(showServerDialog = true)
    }

    fun closeServerDialog() {
        controls.value = controls.value.copy(showServerDialog = false)
    }

    fun clearStatusMessage() {
        controls.value = controls.value.copy(statusMessage = null)
    }

    fun postMessage(message: String) {
        controls.value = controls.value.copy(statusMessage = message)
    }

    fun recordDirectDownload(item: MediaItemEntity) {
        val serverUrl = uiState.value.lanServerUrl
        viewModelScope.launch {
            repository.recordView(item, serverUrl)
        }
    }

    fun addItem(
        title: String,
        category: MediaCategory,
        mediaType: MediaContentType,
        description: String,
        duration: String,
        releaseYear: Int
    ) {
        if (title.trim().length < 2) {
            controls.value = controls.value.copy(statusMessage = "يرجى إدخال عنوان صالح للمحتوى")
            return
        }
        viewModelScope.launch {
            repository.addItem(title, category, mediaType, description, duration, releaseYear)
            controls.value = controls.value.copy(
                showAddDialog = false,
                category = category,
                statusMessage = "تم حفظ «${title.trim()}» في قاعدة البيانات المحلية"
            )
        }
    }

    fun deleteItem(item: MediaItemEntity) {
        viewModelScope.launch {
            repository.deleteItem(item.id)
            controls.value = controls.value.copy(
                selectedItemId = null,
                statusMessage = "تم حذف المحتوى من المكتبة المحلية"
            )
        }
    }

    fun syncFromLanServer(urlInput: String) {
        val cleaned = urlInput.trim().trimEnd('/')
        controls.value = controls.value.copy(isSyncing = true)
        viewModelScope.launch {
            preferences.setLanServerUrl(cleaned)
            val result = repository.syncFromLanServer(cleaned)
            result.fold(
                onSuccess = { count ->
                    controls.value = controls.value.copy(
                        isSyncing = false,
                        showServerDialog = false,
                        statusMessage = "تمت المزامنة بنجاح من خادم مجلة الكامل ($count عنصر)"
                    )
                },
                onFailure = { err ->
                    controls.value = controls.value.copy(
                        isSyncing = false,
                        statusMessage = "تعذر الاتصال بالخادم المحلي: ${err.message ?: "تحقق من العنوان والمنفذ 8080"}"
                    )
                }
            )
        }
    }

    class Factory(
        private val repository: MediaRepository,
        private val preferences: PreferencesRepository
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            return MajalatViewModel(repository, preferences) as T
        }
    }
}
