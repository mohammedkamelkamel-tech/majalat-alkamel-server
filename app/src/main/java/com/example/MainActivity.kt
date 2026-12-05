package com.example

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.lifecycle.viewmodel.compose.viewModel
import com.example.data.MajalatDatabase
import com.example.data.MediaRepository
import com.example.data.PreferencesRepository
import com.example.ui.MajalatApp
import com.example.ui.MajalatViewModel

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        val database = MajalatDatabase.getInstance(applicationContext)
        val repository = MediaRepository(database.mediaItemDao())
        val preferences = PreferencesRepository(applicationContext)

        setContent {
            val viewModel: MajalatViewModel = viewModel(
                factory = MajalatViewModel.Factory(repository, preferences)
            )
            MajalatApp(viewModel = viewModel)
        }
    }
}
