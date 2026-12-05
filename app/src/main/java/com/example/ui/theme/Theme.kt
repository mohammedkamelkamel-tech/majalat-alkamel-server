package com.example.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp

private val MajalatDarkColorScheme = darkColorScheme(
    primary = DarkGoldPrimary,
    onPrimary = DarkOnGold,
    primaryContainer = DarkGoldContainer,
    onPrimaryContainer = DarkOnGoldContainer,
    secondary = DarkEmeraldSecondary,
    onSecondary = DarkOnEmerald,
    secondaryContainer = DarkEmeraldContainer,
    onSecondaryContainer = DarkOnEmeraldContainer,
    tertiary = DarkEmeraldSecondary,
    background = DarkCanvas,
    onBackground = DarkOnSurface,
    surface = DarkSurface,
    onSurface = DarkOnSurface,
    surfaceVariant = DarkSurfaceElevated,
    onSurfaceVariant = DarkOnSurfaceVariant,
    surfaceContainerLow = DarkSurface,
    surfaceContainer = DarkSurfaceElevated,
    surfaceContainerHigh = DarkSurfaceHighest,
    outline = DarkOutline,
    outlineVariant = DarkOutline.copy(alpha = 0.5f),
    error = DarkError
)

private val MajalatLightColorScheme = lightColorScheme(
    primary = LightEmeraldPrimary,
    onPrimary = LightOnEmerald,
    primaryContainer = LightEmeraldContainer,
    onPrimaryContainer = LightOnEmeraldContainer,
    secondary = LightGoldSecondary,
    onSecondary = LightOnGold,
    secondaryContainer = LightGoldContainer,
    onSecondaryContainer = LightOnGoldContainer,
    tertiary = LightGoldSecondary,
    background = LightCanvas,
    onBackground = LightOnSurface,
    surface = LightSurface,
    onSurface = LightOnSurface,
    surfaceVariant = LightSurfaceElevated,
    onSurfaceVariant = LightOnSurfaceVariant,
    surfaceContainerLow = LightSurface,
    surfaceContainer = LightSurfaceElevated,
    surfaceContainerHigh = LightSurfaceHighest,
    outline = LightOutline,
    outlineVariant = LightOutline.copy(alpha = 0.55f),
    error = LightError
)

private val MajalatShapes = Shapes(
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(22.dp),
    extraLarge = RoundedCornerShape(28.dp)
)

@Composable
fun MajalatAlKamelTheme(
    darkTheme: Boolean = true,
    content: @Composable () -> Unit
) {
    val colorScheme = if (darkTheme) MajalatDarkColorScheme else MajalatLightColorScheme

    MaterialTheme(
        colorScheme = colorScheme,
        typography = AppTypography,
        shapes = MajalatShapes,
        content = content
    )
}
