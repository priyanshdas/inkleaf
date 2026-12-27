// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/** The top of a screen: its title, large, with optional buttons beside it and whatever goes under it. */
@Composable
fun ScreenHeader(
    title: String,
    modifier: Modifier = Modifier,
    leading: (@Composable () -> Unit)? = null,
    actions: @Composable () -> Unit = {},
    content: @Composable ColumnScope.() -> Unit = {},
) {
    Column(modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.statusBars).padding(top = 10.dp, bottom = 6.dp)) {
        Row(
            // a back button has its own space around it, so it starts closer to the edge
            Modifier.fillMaxWidth().padding(start = if (leading != null) 8.dp else EDGE, end = 8.dp).heightIn(min = 56.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (leading != null) {
                leading()
                Spacer(Modifier.size(6.dp))
            }
            Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.headlineMedium)
            actions()
        }
        Column(Modifier.padding(horizontal = EDGE), content = content)
    }
}

/** A search box. Ctrl+F puts the cursor in it, through [focus]. */
@Composable
fun SearchField(value: String, onChange: (String) -> Unit, placeholder: String, focus: FocusRequester = remember { FocusRequester() }) {
    val shape = RoundedCornerShape(16.dp)
    val source = remember { MutableInteractionSource() }
    val scheme = MaterialTheme.colorScheme
    Row(
        Modifier
            .padding(top = 6.dp, bottom = 6.dp)
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .focusRing(source, shape)
            .clip(shape)
            .background(scheme.surfaceContainer)
            .border(1.dp, scheme.outline.copy(alpha = if (LocalHighContrast.current) 1f else 0.55f), shape)
            .padding(start = 16.dp, end = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Lc(R.drawable.lc_search, null, tint = Inkleaf.colors.muted, size = 20.dp)
        BasicTextField(
            value, onChange, singleLine = true, interactionSource = source,
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = scheme.onSurface),
            cursorBrush = SolidColor(scheme.primary),
            modifier = Modifier.weight(1f).heightIn(min = 52.dp).focusRequester(focus).semantics { contentDescription = placeholder },
            // the whole height of the box takes the tap, not just the line of text
            decorationBox = { field ->
                Box(Modifier.heightIn(min = 52.dp).padding(start = 12.dp, top = 12.dp, bottom = 12.dp), contentAlignment = Alignment.CenterStart) {
                    // the field itself says this to screen readers
                    if (value.isEmpty()) Text(placeholder, Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.bodyMedium, color = Inkleaf.colors.muted, maxLines = 1)
                    field()
                }
            },
        )
        if (value.isNotEmpty()) IconTap(R.drawable.lc_x, tr("Clear")) { onChange("") } else Spacer(Modifier.size(14.dp))
    }
}

/** The leaf mark, drawn from the same shape as the app icon. */
@Composable
fun LeafMark(size: androidx.compose.ui.unit.Dp = 26.dp) {
    androidx.compose.foundation.Image(
        androidx.compose.ui.res.painterResource(R.drawable.leaf_mark), null, Modifier.size(size),
    )
}
