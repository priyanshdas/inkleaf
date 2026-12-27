// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import android.view.KeyEvent

// A keyboard connected to the phone or tablet (or a Chromebook's own). Tab and the arrow keys
// move between buttons by themselves; these are the shortcuts, the same ones as on a computer.

/** One key press, without Android's event object, so it can be tested on its own. */
data class Key(val code: Int, val ctrl: Boolean = false, val shift: Boolean = false)

/** Where the activity hands over key presses. The screen showing at the time decides what they do. */
class Keys {
    internal var handler: ((Key) -> Boolean)? = null

    /** True when the key meant something here. */
    fun press(key: Key): Boolean = handler?.invoke(key) ?: false
}

/** A shortcut, for the list Android shows with Meta+/ */
data class ShortcutHelp(val title: String, val code: Int, val shift: Boolean = false)

val SHORTCUTS = listOf(
    ShortcutHelp(msg("Open file"), KeyEvent.KEYCODE_O),
    ShortcutHelp(msg("New blank PDF"), KeyEvent.KEYCODE_N),
    ShortcutHelp(msg("Find"), KeyEvent.KEYCODE_F),
    ShortcutHelp(msg("Save"), KeyEvent.KEYCODE_S),
    ShortcutHelp(msg("Print…"), KeyEvent.KEYCODE_P),
    ShortcutHelp(msg("Undo"), KeyEvent.KEYCODE_Z),
    ShortcutHelp(msg("Redo"), KeyEvent.KEYCODE_Z, shift = true),
    ShortcutHelp(msg("Files"), KeyEvent.KEYCODE_1),
    ShortcutHelp(msg("Tools"), KeyEvent.KEYCODE_2),
    ShortcutHelp(msg("Computer"), KeyEvent.KEYCODE_3),
)

internal fun shortcut(
    key: Key,
    engine: EngineState,
    reading: Boolean,
    actions: Actions,
    onTab: (Tab) -> Unit,
    onSearch: () -> Boolean,
): Boolean {
    // the editor's own dialogs, and text being typed on the page, keep their keys
    if (engine.overlay || (reading && engine.editingText)) return false
    if (!key.ctrl) {
        if (!reading) return false
        return when (key.code) {
            KeyEvent.KEYCODE_PAGE_DOWN -> (engine.page < engine.pages).also { if (it) actions.goToPage(engine.page + 1) }
            KeyEvent.KEYCODE_PAGE_UP -> (engine.page > 1).also { if (it) actions.goToPage(engine.page - 1) }
            KeyEvent.KEYCODE_FORWARD_DEL -> (engine.selection != null).also { if (it) actions.deleteSelection() }
            else -> false
        }
    }
    when (key.code) {
        KeyEvent.KEYCODE_O -> actions.openFile()
        KeyEvent.KEYCODE_N -> actions.newBlank()
        KeyEvent.KEYCODE_1 -> onTab(Tab.Files)
        KeyEvent.KEYCODE_2 -> onTab(Tab.Tools)
        KeyEvent.KEYCODE_3 -> onTab(Tab.Devices)
        KeyEvent.KEYCODE_F -> if (reading) actions.run("find") else return onSearch()
        else -> {
            // the rest act on the open document, so only while it's showing (Ctrl+Z in a search
            // box must not undo something on a page out of sight)
            if (!reading) return false
            when (key.code) {
                KeyEvent.KEYCODE_S -> actions.save()
                KeyEvent.KEYCODE_P -> actions.run("print")
                KeyEvent.KEYCODE_Z -> if (key.shift) actions.redo() else actions.undo()
                KeyEvent.KEYCODE_Y -> actions.redo()
                KeyEvent.KEYCODE_D -> if (engine.selection != null) actions.duplicate() else return false
                else -> return false
            }
        }
    }
    return true
}
