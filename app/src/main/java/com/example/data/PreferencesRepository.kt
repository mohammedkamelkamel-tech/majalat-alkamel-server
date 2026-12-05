package com.example.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

private val Context.majalatDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "majalat_alkamel_prefs"
)

class PreferencesRepository(private val context: Context) {
    private object Keys {
        val IS_DARK_THEME = booleanPreferencesKey("is_dark_theme")
        val LAN_SERVER_URL = stringPreferencesKey("lan_server_url")
    }

    val isDarkTheme: Flow<Boolean> = context.majalatDataStore.data.map { prefs ->
        prefs[Keys.IS_DARK_THEME] ?: true
    }

    val lanServerUrl: Flow<String> = context.majalatDataStore.data.map { prefs ->
        prefs[Keys.LAN_SERVER_URL] ?: "http://192.168.1.10:8080"
    }

    suspend fun setDarkTheme(isDark: Boolean) {
        context.majalatDataStore.edit { prefs ->
            prefs[Keys.IS_DARK_THEME] = isDark
        }
    }

    suspend fun setLanServerUrl(url: String) {
        context.majalatDataStore.edit { prefs ->
            prefs[Keys.LAN_SERVER_URL] = url.trim().trimEnd('/')
        }
    }
}
