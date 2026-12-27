// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// Inkleaf's look on the phone: warm paper with ink on it, and leaf green for the one thing to
// press and for whatever is on. The deep green of the desktop app and the website is kept for
// the welcome screen and the bar above an open document.
//
// Every pair of text and background here reaches 4.5:1 or better (7:1 in high contrast), and
// the edges of things you can press reach 3:1. ContrastTest checks them.

/** Colours Material's scheme has no name for. */
@Immutable
data class InkleafColors(
    /** the deep green behind the welcome screen and the reader's top bar */
    val frame: Color,
    val frameHigh: Color,
    val onFrame: Color,
    val onFrameMuted: Color,
    /** the bright leaf green used for "on" inside the frame */
    val leaf: Color,
    /** the workspace behind pages */
    val reader: Color,
    val paper: Color,
    val line: Color,
    val muted: Color,
)

private val Light = InkleafColors(
    frame = Color(0xFF123B2F),
    frameHigh = Color(0xFF1C4A3C),
    onFrame = Color(0xFFF4F1EA),
    onFrameMuted = Color(0xFFB4CCC1),
    leaf = Color(0xFF74D4A4),
    reader = Color(0xFFE5E1D7),
    paper = Color(0xFFF4F1EA),
    line = Color(0xFFE1DDD3),
    muted = Color(0xFF57635D),
)

private val Dark = InkleafColors(
    frame = Color(0xFF0D241D),
    frameHigh = Color(0xFF163429),
    onFrame = Color(0xFFDCEBE4),
    onFrameMuted = Color(0xFF8FAE9F),
    leaf = Color(0xFF74D4A4),
    reader = Color(0xFF0B1814),
    paper = Color(0xFF111C18),
    line = Color(0xFF26332E),
    muted = Color(0xFFA3B2AA),
)

private val LightContrast = Light.copy(
    frame = Color(0xFF05241A),
    onFrame = Color.White,
    onFrameMuted = Color(0xFFE4F2EB),
    leaf = Color(0xFF9BF0C6),
    reader = Color(0xFFD9D9D9),
    paper = Color.White,
    line = Color(0xFF3B4641),
    muted = Color(0xFF26302B),
)

private val DarkContrast = Dark.copy(
    frame = Color.Black,
    onFrame = Color.White,
    onFrameMuted = Color(0xFFE4F2EB),
    leaf = Color(0xFF9BF0C6),
    reader = Color.Black,
    paper = Color.Black,
    line = Color(0xFFB9C6BF),
    muted = Color(0xFFE0E8E4),
)

private val LightScheme: ColorScheme = lightColorScheme(
    primary = Color(0xFF2B7356),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFCFEBDD),
    onPrimaryContainer = Color(0xFF0D3324),
    secondary = Color(0xFF123B2F),
    onSecondary = Color(0xFFF4F1EA),
    secondaryContainer = Color(0xFFE3EDE7),
    onSecondaryContainer = Color(0xFF123B2F),
    background = Light.paper,
    onBackground = Color(0xFF14201B),
    surface = Light.paper,
    onSurface = Color(0xFF14201B),
    surfaceVariant = Color(0xFFEAE6DD),
    onSurfaceVariant = Color(0xFF4F5C55),
    surfaceContainerLowest = Color.White,
    surfaceContainerLow = Color(0xFFFAF8F3),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFF0EDE5),
    surfaceContainerHighest = Color(0xFFE9E5DC),
    outline = Color(0xFF7E8A84),
    outlineVariant = Light.line,
    error = Color(0xFFC4314B),
)

private val DarkScheme: ColorScheme = darkColorScheme(
    primary = Color(0xFF74D4A4),
    onPrimary = Color(0xFF06261A),
    primaryContainer = Color(0xFF1F5A43),
    onPrimaryContainer = Color(0xFFCFEBDD),
    secondary = Color(0xFF8FAE9F),
    onSecondary = Color(0xFF0D241D),
    secondaryContainer = Color(0xFF1C3A30),
    onSecondaryContainer = Color(0xFFDCEBE4),
    background = Dark.paper,
    onBackground = Color(0xFFE3ECE7),
    surface = Dark.paper,
    onSurface = Color(0xFFE3ECE7),
    surfaceVariant = Color(0xFF1B2823),
    onSurfaceVariant = Color(0xFFA9B8B0),
    surfaceContainerLowest = Color(0xFF0B1512),
    surfaceContainerLow = Color(0xFF14211C),
    surfaceContainer = Color(0xFF17251F),
    surfaceContainerHigh = Color(0xFF1C2B25),
    surfaceContainerHighest = Color(0xFF22322B),
    outline = Color(0xFF72817A),
    outlineVariant = Dark.line,
    error = Color(0xFFFF8A9B),
)

private val LightContrastScheme = LightScheme.copy(
    primary = Color(0xFF07472F),
    primaryContainer = Color(0xFF07472F),
    onPrimaryContainer = Color.White,
    secondaryContainer = Color(0xFFE3EDE7),
    onSecondaryContainer = Color(0xFF05241A),
    background = LightContrast.paper,
    onBackground = Color.Black,
    surface = LightContrast.paper,
    onSurface = Color.Black,
    onSurfaceVariant = Color(0xFF1D2521),
    surfaceContainer = Color.White,
    surfaceContainerLow = Color.White,
    surfaceContainerHigh = Color(0xFFF2F2F2),
    outline = Color(0xFF1D2521),
    outlineVariant = LightContrast.line,
    error = Color(0xFF8E0F28),
)

private val DarkContrastScheme = DarkScheme.copy(
    primary = Color(0xFF9BF0C6),
    onPrimary = Color.Black,
    primaryContainer = Color(0xFF9BF0C6),
    onPrimaryContainer = Color.Black,
    secondaryContainer = Color(0xFF12281F),
    onSecondaryContainer = Color.White,
    background = DarkContrast.paper,
    onBackground = Color.White,
    surface = DarkContrast.paper,
    onSurface = Color.White,
    onSurfaceVariant = Color(0xFFE6ECE9),
    surfaceContainer = Color.Black,
    surfaceContainerLow = Color.Black,
    surfaceContainerHigh = Color(0xFF1A1A1A),
    outline = Color(0xFFE6ECE9),
    outlineVariant = DarkContrast.line,
    error = Color(0xFFFFB3BE),
)

/** The colours for a look: Material's own, and Inkleaf's extra ones. */
internal fun inkleafColors(dark: Boolean, highContrast: Boolean): Pair<ColorScheme, InkleafColors> = when {
    dark && highContrast -> DarkContrastScheme to DarkContrast
    dark -> DarkScheme to Dark
    highContrast -> LightContrastScheme to LightContrast
    else -> LightScheme to Light
}

val InstrumentSans = FontFamily(
    Font(R.font.instrument_sans_regular, FontWeight.Normal),
    Font(R.font.instrument_sans_medium, FontWeight.Medium),
    Font(R.font.instrument_sans_semibold, FontWeight.SemiBold),
    Font(R.font.instrument_sans_bold, FontWeight.Bold),
)

private fun style(size: Int, weight: FontWeight, line: Int, tracking: Double = 0.0) = TextStyle(
    fontFamily = InstrumentSans, fontWeight = weight, fontSize = size.sp, lineHeight = line.sp, letterSpacing = tracking.sp,
)

// sizes are in sp, so all of them grow with the phone's own text size; nothing is under 13
private val InkleafType = Typography(
    displaySmall = style(34, FontWeight.Bold, 41, -0.6),
    headlineMedium = style(29, FontWeight.Bold, 36, -0.5),
    headlineSmall = style(23, FontWeight.SemiBold, 30, -0.3),
    titleLarge = style(20, FontWeight.SemiBold, 26, -0.2),
    titleMedium = style(17, FontWeight.SemiBold, 23, -0.1),
    titleSmall = style(16, FontWeight.Medium, 22),
    bodyLarge = style(17, FontWeight.Normal, 25),
    bodyMedium = style(16, FontWeight.Normal, 23),
    bodySmall = style(14, FontWeight.Normal, 20),
    labelLarge = style(15, FontWeight.SemiBold, 20),
    labelMedium = style(13, FontWeight.SemiBold, 18),
    labelSmall = style(13, FontWeight.Medium, 17),
)

private val InkleafShapes = Shapes(
    extraSmall = RoundedCornerShape(6.dp),
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

val LocalInkleafColors = staticCompositionLocalOf { Light }

/** High contrast is on: shapes get outlines, since they can't rely on soft tints. */
val LocalHighContrast = staticCompositionLocalOf { false }

/** Shortcut for the extra colours: Inkleaf.colors.frame */
object Inkleaf {
    val colors: InkleafColors
        @Composable get() = LocalInkleafColors.current
}

@Composable
fun InkleafTheme(dark: Boolean, highContrast: Boolean = false, content: @Composable () -> Unit) {
    val (scheme, extra) = inkleafColors(dark, highContrast)
    CompositionLocalProvider(LocalInkleafColors provides extra, LocalHighContrast provides highContrast) {
        MaterialTheme(colorScheme = scheme, typography = InkleafType, shapes = InkleafShapes) {
            // text is ink-on-paper by default (or paper-on-ink in the dark)
            CompositionLocalProvider(androidx.compose.material3.LocalContentColor provides scheme.onBackground, content = content)
        }
    }
}
