// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Keeps touches from reaching the editor engine's page, which sits underneath the native
 * screens. Everything opaque uses this; only the reader's page area leaves touches alone.
 *
 * Being here is enough: once a touch lands on something in Compose that listens for touches,
 * Android hands the whole gesture to this view and the page below never sees it. So it only
 * listens, and claims nothing. (It used to mark every touch as used, and the lists inside,
 * which wait to see whether a finger is scrolling, took that as someone else having it and
 * didn't scroll.)
 */
fun Modifier.ownTouches(): Modifier = pointerInput(Unit) {
    awaitPointerEventScope {
        while (true) awaitPointerEvent()
    }
}

/** A thick outline around whatever a keyboard, switch or D-pad is on. Touch never shows it. */
@Composable
fun Modifier.focusRing(source: InteractionSource, shape: Shape, color: Color = MaterialTheme.colorScheme.primary): Modifier {
    val focused by source.collectIsFocusedAsState()
    return if (focused) border(3.dp, color, shape) else this
}

/** Something to press: at least 48 dp each way, clipped to [shape], ringed when a keyboard is on it. */
@Composable
fun Modifier.press(
    shape: Shape,
    enabled: Boolean = true,
    role: Role = Role.Button,
    ring: Color = MaterialTheme.colorScheme.primary,
    onClick: () -> Unit,
): Modifier {
    val source = remember { MutableInteractionSource() }
    return defaultMinSize(48.dp, 48.dp).focusRing(source, shape, ring).clip(shape)
        .clickable(source, ripple(), enabled = enabled, role = role, onClick = onClick)
}

/** One choice out of several (a tab, a colour, a tool). Screen readers hear which one is chosen. */
@Composable
fun Modifier.choice(
    selected: Boolean,
    shape: Shape,
    role: Role = Role.RadioButton,
    ring: Color = MaterialTheme.colorScheme.primary,
    onClick: () -> Unit,
): Modifier {
    val source = remember { MutableInteractionSource() }
    return defaultMinSize(48.dp, 48.dp).focusRing(source, shape, ring).clip(shape)
        .selectable(selected, source, ripple(), role = role, onClick = onClick)
}

/** On or off. */
@Composable
fun Modifier.onOff(on: Boolean, shape: Shape, role: Role = Role.Switch, onChange: (Boolean) -> Unit): Modifier {
    val source = remember { MutableInteractionSource() }
    return defaultMinSize(48.dp, 48.dp).focusRing(source, shape).clip(shape)
        .toggleable(on, source, ripple(), role = role, onValueChange = onChange)
}

/** An edge for tinted shapes when high contrast is on; nothing otherwise. */
@Composable
fun Modifier.contrastEdge(shape: Shape): Modifier =
    if (LocalHighContrast.current) border(1.5.dp, MaterialTheme.colorScheme.outline, shape) else this

/** One of the Lucide icons (res/drawable/lc_*.xml), tinted like text. */
@Composable
fun Lc(@DrawableRes icon: Int, contentDescription: String?, modifier: Modifier = Modifier, tint: Color = Color.Unspecified, size: Dp = 22.dp) {
    if (tint == Color.Unspecified) Icon(painterResource(icon), contentDescription, modifier.size(size))
    else Icon(painterResource(icon), contentDescription, modifier.size(size), tint = tint)
}

fun parseColor(hex: String): Color = runCatching {
    val clean = hex.removePrefix("#")
    val value = clean.toLong(16)
    if (clean.length == 6) Color(0xFF000000 or value) else Color(value)
}.getOrDefault(Color.Black)

/** A page picture with a soft paper shadow, or a plain sheet with lines while there isn't one yet. */
@Composable
fun PagePicture(image: ImageBitmap?, modifier: Modifier = Modifier, corner: Dp = 6.dp) {
    val shape = RoundedCornerShape(corner)
    Box(
        modifier
            .aspectRatio(0.72f)
            .shadow(2.dp, shape, ambientColor = Color(0x2214201B), spotColor = Color(0x2214201B))
            .clip(shape)
            .background(Color.White)
            .border(1.dp, Color(0x2414201B), shape),
    ) {
        if (image != null) {
            Image(image, null, Modifier.matchParentSize(), contentScale = ContentScale.Crop, alignment = Alignment.TopCenter)
        } else {
            Column(Modifier.padding(horizontal = 7.dp, vertical = 9.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Box(Modifier.fillMaxWidth(0.55f).height(3.dp).clip(CircleShape).background(Color(0xFFB4BFB9)))
                repeat(5) { i ->
                    Box(Modifier.fillMaxWidth(if (i == 4) 0.6f else 1f).height(2.dp).clip(CircleShape).background(Color(0xFFDCE1DE)))
                }
            }
        }
    }
}

/** "Recent files", "Organize": the heading above a group. Screen readers can jump between these. */
@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier.fillMaxWidth().padding(start = EDGE, end = EDGE, top = 22.dp, bottom = 10.dp).semantics { heading() },
        style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurface,
    )
}

/** The space down both sides of every screen: headings, rows and buttons all line up on it. */
val EDGE = 20.dp

/** A round icon button. [label] is what screen readers say. */
@Composable
fun IconTap(@DrawableRes icon: Int, label: String, modifier: Modifier = Modifier, enabled: Boolean = true, tint: Color = MaterialTheme.colorScheme.onSurface, ring: Color = MaterialTheme.colorScheme.primary, onClick: () -> Unit) {
    Box(modifier.size(48.dp).press(CircleShape, enabled = enabled, ring = ring, onClick = onClick), contentAlignment = Alignment.Center) {
        Lc(icon, label, tint = if (enabled) tint else tint.copy(alpha = 0.38f), size = 23.dp)
    }
}

/** Rows that belong together, on one sheet. */
@Composable
fun Group(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val shape = RoundedCornerShape(20.dp)
    Column(
        modifier.fillMaxWidth().padding(horizontal = EDGE - 4.dp).clip(shape).background(MaterialTheme.colorScheme.surfaceContainer).contrastEdge(shape),
        content = content,
    )
}

/**
 * A row in a list: icon, title, optional detail, optional trailing part. It grows with the text
 * rather than cutting it off. [switch] makes the whole row an on/off switch.
 */
@Composable
fun ListRow(
    @DrawableRes icon: Int,
    title: String,
    detail: String? = null,
    modifier: Modifier = Modifier,
    switch: Boolean? = null,
    trailing: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    val shape = RoundedCornerShape(16.dp)
    Row(
        modifier
            .fillMaxWidth()
            .then(
                when {
                    onClick == null -> Modifier.semantics(mergeDescendants = true) {}
                    switch != null -> Modifier.onOff(switch, shape) { onClick() }
                    else -> Modifier.press(shape, onClick = onClick)
                },
            )
            .heightIn(min = 60.dp)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Lc(icon, null, tint = MaterialTheme.colorScheme.primary, size = 24.dp)
        Spacer(Modifier.size(16.dp))
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleSmall)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (switch != null) {
            Spacer(Modifier.size(12.dp))
            // the row is the switch; this only shows it
            Switch(switch, null, colors = SwitchDefaults.colors(checkedTrackColor = MaterialTheme.colorScheme.primary))
        }
        trailing?.invoke()
    }
}

/** The names of the colours marks can have, for screen readers. */
@Composable
fun colorName(hex: String): String = when (hex.lowercase()) {
    "#1a1a1a" -> tr("Black")
    "#1d3f91" -> tr("Dark blue")
    "#2b7bd6" -> tr("Blue")
    "#1f8a5b" -> tr("Green")
    "#d1345b", "#c4314b" -> tr("Red")
    "#e8590c", "#b9620f", "#ffc37a" -> tr("Orange")
    "#7c3aed", "#c9b6ff" -> tr("Purple")
    "#ffffff" -> tr("White")
    "#ffe169", "#ffd166" -> tr("Yellow")
    "#b8f28b", "#9be38a" -> tr("Light green")
    "#9fe3ff", "#8fd3ff" -> tr("Light blue")
    "#ffb3d1", "#ffadc8" -> tr("Pink")
    "#555555" -> tr("Grey")
    else -> hex
}

/** A colour to pick. The chosen one has a ring and a tick, so it doesn't depend on seeing the colour. */
@Composable
fun Swatch(color: String, selected: Boolean, onClick: () -> Unit) {
    val name = colorName(color)
    val fill = parseColor(color)
    Box(
        Modifier.size(48.dp).choice(selected, CircleShape, onClick = onClick).semantics { contentDescription = name },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .size(40.dp)
                .then(if (selected) Modifier.border(2.5.dp, MaterialTheme.colorScheme.primary, CircleShape) else Modifier)
                .padding(5.dp)
                .clip(CircleShape)
                .background(fill)
                .border(1.dp, MaterialTheme.colorScheme.outline, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) Lc(R.drawable.lc_check, null, tint = if (fill.luminance() > 0.4f) Color.Black else Color.White, size = 17.dp)
        }
    }
}
