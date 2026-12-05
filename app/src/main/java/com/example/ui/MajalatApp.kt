package com.example.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Sort
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.SearchOff
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.R
import com.example.data.MediaCategory
import com.example.data.MediaItemEntity
import com.example.ui.components.AddContentDialog
import com.example.ui.components.CategoryRibbon
import com.example.ui.components.ItemDetailScreen
import com.example.ui.components.LanServerDialog
import com.example.ui.components.MajalatTopBar
import com.example.ui.components.MediaPosterCard
import com.example.ui.theme.MajalatAlKamelTheme

@Composable
fun MajalatApp(viewModel: MajalatViewModel) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }

    LaunchedEffect(uiState.statusMessage) {
        val message = uiState.statusMessage
        if (!message.isNullOrBlank()) {
            snackbarHostState.showSnackbar(message)
            viewModel.clearStatusMessage()
        }
    }

    CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Rtl) {
        MajalatAlKamelTheme(darkTheme = uiState.isDarkTheme) {
            val activeItem = uiState.selectedItem
            if (activeItem != null) {
                ItemDetailScreen(
                    item = activeItem,
                    lanServerUrl = uiState.lanServerUrl,
                    onBack = viewModel::closeItem,
                    onDelete = { viewModel.deleteItem(activeItem) },
                    onDirectDownloadTriggered = { viewModel.recordDirectDownload(activeItem) },
                    onShowMessage = viewModel::postMessage
                )
            } else {
                val showShelves = uiState.selectedCategory == MediaCategory.ALL &&
                    uiState.searchQuery.isBlank()

                Scaffold(
                    contentWindowInsets = WindowInsets(0, 0, 0, 0),
                    containerColor = MaterialTheme.colorScheme.background,
                    snackbarHost = {
                        SnackbarHost(
                            hostState = snackbarHostState,
                            modifier = Modifier.navigationBarsPadding()
                        )
                    },
                    topBar = {
                        MajalatTopBar(
                            isDarkTheme = uiState.isDarkTheme,
                            searchQuery = uiState.searchQuery,
                            onSearchQueryChange = viewModel::updateSearchQuery,
                            onToggleTheme = viewModel::toggleTheme,
                            onOpenServerSettings = viewModel::openServerDialog,
                            onBrandClick = {
                                viewModel.selectCategory(MediaCategory.ALL)
                                viewModel.updateSearchQuery("")
                            }
                        )
                    },
                    floatingActionButton = {
                        FloatingActionButton(
                            onClick = viewModel::openAddDialog,
                            containerColor = MaterialTheme.colorScheme.primary,
                            contentColor = MaterialTheme.colorScheme.onPrimary,
                            modifier = Modifier
                                .navigationBarsPadding()
                                .testTag("add_content_fab")
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Add,
                                contentDescription = stringResource(id = R.string.add_content_action)
                            )
                        }
                    }
                ) { innerPadding ->
                    LazyVerticalGrid(
                        columns = GridCells.Adaptive(minSize = 162.dp),
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(innerPadding)
                            .testTag("media_grid"),
                        contentPadding = PaddingValues(
                            start = 16.dp,
                            end = 16.dp,
                            top = 4.dp,
                            bottom = 96.dp
                        ),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        item(span = { GridItemSpan(maxLineSpan) }, key = "category_ribbon_header") {
                            Column(modifier = Modifier.fillMaxWidth()) {
                                CategoryRibbon(
                                    selectedCategory = uiState.selectedCategory,
                                    categoryCounts = uiState.categoryCounts,
                                    onSelectCategory = viewModel::selectCategory
                                )

                                if (showShelves && uiState.latestItems.isNotEmpty()) {
                                    HighlightShelfRow(
                                        title = "الأحدث إضافة",
                                        items = uiState.latestItems,
                                        onItemClick = viewModel::openItem,
                                        testTag = "latest_shelf"
                                    )
                                }

                                if (showShelves && uiState.mostViewedItems.isNotEmpty()) {
                                    HighlightShelfRow(
                                        title = "الأكثر مشاهدة",
                                        items = uiState.mostViewedItems,
                                        onItemClick = viewModel::openItem,
                                        testTag = "most_viewed_shelf"
                                    )
                                }

                                Surface(
                                    shape = MaterialTheme.shapes.medium,
                                    color = MaterialTheme.colorScheme.surface,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 8.dp, bottom = 6.dp)
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 14.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                                        ) {
                                            Surface(
                                                shape = CircleShape,
                                                color = MaterialTheme.colorScheme.secondary,
                                                modifier = Modifier.size(9.dp)
                                            ) {}
                                            Text(
                                                text = "SQLite محلي • ${uiState.totalItemCount} عنصر • ${uiState.totalViews} مشاهدة",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant
                                            )
                                        }

                                        TextButton(
                                            onClick = viewModel::toggleSortByViews,
                                            modifier = Modifier.testTag("sort_toggle_button")
                                        ) {
                                            Icon(
                                                imageVector = Icons.AutoMirrored.Rounded.Sort,
                                                contentDescription = null,
                                                modifier = Modifier.size(16.dp)
                                            )
                                            Spacer(modifier = Modifier.width(4.dp))
                                            Text(
                                                text = if (uiState.sortByViews) "الأكثر مشاهدة" else "الأحدث",
                                                style = MaterialTheme.typography.labelMedium
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        if (uiState.items.isEmpty()) {
                            item(span = { GridItemSpan(maxLineSpan) }, key = "empty_state") {
                                Surface(
                                    shape = MaterialTheme.shapes.large,
                                    color = MaterialTheme.colorScheme.surface,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(vertical = 24.dp)
                                ) {
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 24.dp, vertical = 36.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(10.dp)
                                    ) {
                                        Box(
                                            modifier = Modifier.size(56.dp),
                                            contentAlignment = Alignment.Center
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.SearchOff,
                                                contentDescription = null,
                                                tint = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(44.dp)
                                            )
                                        }
                                        Text(
                                            text = stringResource(id = R.string.empty_search_title),
                                            style = MaterialTheme.typography.titleMedium,
                                            color = MaterialTheme.colorScheme.onSurface
                                        )
                                        Text(
                                            text = stringResource(id = R.string.empty_search_subtitle),
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            textAlign = TextAlign.Center
                                        )
                                    }
                                }
                            }
                        } else {
                            items(uiState.items, key = { it.id }) { item ->
                                MediaPosterCard(
                                    item = item,
                                    onClick = { viewModel.openItem(item) }
                                )
                            }
                        }
                    }
                }
            }

            if (uiState.showAddDialog) {
                AddContentDialog(
                    onDismiss = viewModel::closeAddDialog,
                    onSave = viewModel::addItem
                )
            }

            if (uiState.showServerDialog) {
                LanServerDialog(
                    currentUrl = uiState.lanServerUrl,
                    isSyncing = uiState.isSyncing,
                    onDismiss = viewModel::closeServerDialog,
                    onSync = viewModel::syncFromLanServer
                )
            }
        }
    }
}

@Composable
private fun HighlightShelfRow(
    title: String,
    items: List<MediaItemEntity>,
    onItemClick: (MediaItemEntity) -> Unit,
    testTag: String
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Surface(
                shape = CircleShape,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(width = 4.dp, height = 20.dp)
            ) {}
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge,
                color = MaterialTheme.colorScheme.onBackground
            )
        }

        LazyRow(
            modifier = Modifier
                .fillMaxWidth()
                .testTag(testTag),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            itemsIndexed(items, key = { _, item -> "${testTag}_${item.id}" }) { _, item ->
                MediaPosterCard(
                    item = item,
                    onClick = { onItemClick(item) },
                    modifier = Modifier.width(166.dp)
                )
            }
        }
    }
}

