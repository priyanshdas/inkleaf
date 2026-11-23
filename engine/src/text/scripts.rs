// SPDX-License-Identifier: GPL-3.0-or-later
//! Which writing system a character belongs to, for choosing its font.
//! The same tables as 3.x's script-fonts.ts.

/// A writing system with a font of its own, plus `Symbols` for arrows,
/// shapes and anything else no script font has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Script {
    Latin,
    Arabic,
    Hebrew,
    Devanagari,
    Bengali,
    Gujarati,
    Gurmukhi,
    Tamil,
    Telugu,
    Kannada,
    Malayalam,
    Oriya,
    Sinhala,
    Thai,
    Lao,
    Khmer,
    Myanmar,
    Ethiopic,
    Georgian,
    Armenian,
    /// Simplified Chinese.
    Sc,
    /// Traditional Chinese.
    Tc,
    Jp,
    Kr,
    Symbols,
}

pub const ALL: [Script; 25] = [
    Script::Latin, Script::Arabic, Script::Hebrew, Script::Devanagari, Script::Bengali, Script::Gujarati,
    Script::Gurmukhi, Script::Tamil, Script::Telugu, Script::Kannada, Script::Malayalam, Script::Oriya,
    Script::Sinhala, Script::Thai, Script::Lao, Script::Khmer, Script::Myanmar, Script::Ethiopic,
    Script::Georgian, Script::Armenian, Script::Sc, Script::Tc, Script::Jp, Script::Kr, Script::Symbols,
];

impl Script {
    /// The short name the apps use: "devanagari", "sc", "symbols"…
    pub fn name(self) -> &'static str {
        use Script::*;
        match self {
            Latin => "latin", Arabic => "arabic", Hebrew => "hebrew", Devanagari => "devanagari",
            Bengali => "bengali", Gujarati => "gujarati", Gurmukhi => "gurmukhi", Tamil => "tamil",
            Telugu => "telugu", Kannada => "kannada", Malayalam => "malayalam", Oriya => "oriya",
            Sinhala => "sinhala", Thai => "thai", Lao => "lao", Khmer => "khmer", Myanmar => "myanmar",
            Ethiopic => "ethiopic", Georgian => "georgian", Armenian => "armenian", Sc => "sc", Tc => "tc",
            Jp => "jp", Kr => "kr", Symbols => "symbols",
        }
    }

    pub fn from_name(name: &str) -> Option<Script> {
        ALL.into_iter().find(|s| s.name() == name)
    }

    /// Chinese, Japanese and Korean, whose fonts are downloaded when first needed.
    pub fn is_cjk(self) -> bool {
        matches!(self, Script::Sc | Script::Tc | Script::Jp | Script::Kr)
    }
}

/// What a character is, for picking its font.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CharClass {
    Script(Script),
    /// Chinese characters, written in the Chinese, Japanese or Korean font
    /// depending on the text around them and the user's setting.
    Han,
    /// Combining marks and joiners: they stay with the letter before them.
    Mark,
    /// Spaces, digits, punctuation and Western European letters.
    Common,
}

const RANGES: &[(Script, u32, u32)] = &[
    (Script::Latin, 0x0100, 0x024f), (Script::Latin, 0x0250, 0x02af), (Script::Latin, 0x0370, 0x03ff),
    (Script::Latin, 0x0400, 0x052f), (Script::Latin, 0x1c80, 0x1c8f), (Script::Latin, 0x1e00, 0x1eff),
    (Script::Latin, 0x1f00, 0x1fff), (Script::Latin, 0x2c60, 0x2c7f), (Script::Latin, 0x2de0, 0x2dff),
    (Script::Latin, 0xa640, 0xa69f), (Script::Latin, 0xa720, 0xa7ff), (Script::Latin, 0x20a0, 0x20cf),
    (Script::Armenian, 0x0530, 0x058f), (Script::Armenian, 0xfb13, 0xfb17),
    (Script::Hebrew, 0x0590, 0x05ff), (Script::Hebrew, 0xfb1d, 0xfb4f),
    (Script::Arabic, 0x0600, 0x06ff), (Script::Arabic, 0x0750, 0x077f), (Script::Arabic, 0x0870, 0x08ff),
    (Script::Arabic, 0xfb50, 0xfdff), (Script::Arabic, 0xfe70, 0xfeff),
    (Script::Devanagari, 0x0900, 0x097f), (Script::Devanagari, 0xa8e0, 0xa8ff), (Script::Devanagari, 0x1cd0, 0x1cff),
    (Script::Bengali, 0x0980, 0x09ff), (Script::Gurmukhi, 0x0a00, 0x0a7f), (Script::Gujarati, 0x0a80, 0x0aff),
    (Script::Oriya, 0x0b00, 0x0b7f), (Script::Tamil, 0x0b80, 0x0bff), (Script::Telugu, 0x0c00, 0x0c7f),
    (Script::Kannada, 0x0c80, 0x0cff), (Script::Malayalam, 0x0d00, 0x0d7f), (Script::Sinhala, 0x0d80, 0x0dff),
    (Script::Thai, 0x0e00, 0x0e7f), (Script::Lao, 0x0e80, 0x0eff),
    (Script::Myanmar, 0x1000, 0x109f), (Script::Myanmar, 0xa9e0, 0xa9ff), (Script::Myanmar, 0xaa60, 0xaa7f),
    (Script::Georgian, 0x10a0, 0x10ff), (Script::Georgian, 0x1c90, 0x1cbf), (Script::Georgian, 0x2d00, 0x2d2f),
    (Script::Kr, 0x1100, 0x11ff), (Script::Kr, 0x3130, 0x318f), (Script::Kr, 0xa960, 0xa97f), (Script::Kr, 0xac00, 0xd7ff),
    (Script::Ethiopic, 0x1200, 0x139f), (Script::Ethiopic, 0x2d80, 0x2ddf), (Script::Ethiopic, 0xab00, 0xab2f),
    (Script::Khmer, 0x1780, 0x17ff), (Script::Khmer, 0x19e0, 0x19ff),
    (Script::Jp, 0x3040, 0x30ff), (Script::Jp, 0x31f0, 0x31ff), (Script::Jp, 0xff65, 0xff9f),
    (Script::Symbols, 0x2100, 0x2bff), (Script::Symbols, 0x2e00, 0x2e7f),
];

/// Chinese characters (used by all three) and shared CJK punctuation.
const HAN: &[(u32, u32)] = &[
    (0x2e80, 0x2fff), (0x3000, 0x303f), (0x3100, 0x312f), (0x31a0, 0x31bf), (0x31c0, 0x31ef), (0x3200, 0x33ff),
    (0x3400, 0x4dbf), (0x4e00, 0x9fff), (0xf900, 0xfaff), (0xfe30, 0xfe4f), (0xff00, 0xff64), (0xffa0, 0xffef),
    (0x20000, 0x3ffff),
];

pub fn classify(c: char) -> CharClass {
    let cp = c as u32;
    let mark = (0x0300..=0x036f).contains(&cp)
        || cp == 0x200c
        || cp == 0x200d
        || (0xfe00..=0xfe0f).contains(&cp)
        || (0x1ab0..=0x1aff).contains(&cp)
        || (0x20d0..=0x20ff).contains(&cp);
    if mark {
        return CharClass::Mark;
    }
    if cp < 0x0100 || (0x2000..=0x206f).contains(&cp) {
        return CharClass::Common;
    }
    if HAN.iter().any(|&(a, b)| (a..=b).contains(&cp)) {
        return CharClass::Han;
    }
    RANGES.iter().find(|&&(_, a, b)| (a..=b).contains(&cp)).map_or(CharClass::Common, |&(s, _, _)| CharClass::Script(s))
}

/// Chinese characters in Japanese text take Japanese forms, in Korean text
/// Korean ones; otherwise the user's preference decides.
pub fn han_for(text: &str, preferred: Script) -> Script {
    for c in text.chars() {
        match classify(c) {
            CharClass::Script(Script::Jp) => return Script::Jp,
            CharClass::Script(Script::Kr) => return Script::Kr,
            _ => {}
        }
    }
    preferred
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn characters_find_their_scripts() {
        assert_eq!(classify('a'), CharClass::Common);
        assert_eq!(classify('é'), CharClass::Common);
        assert_eq!(classify('ā'), CharClass::Script(Script::Latin));
        assert_eq!(classify('न'), CharClass::Script(Script::Devanagari));
        assert_eq!(classify('ব'), CharClass::Script(Script::Bengali));
        assert_eq!(classify('ف'), CharClass::Script(Script::Arabic));
        assert_eq!(classify('中'), CharClass::Han);
        assert_eq!(classify('\u{0301}'), CharClass::Mark);
        assert_eq!(classify('→'), CharClass::Script(Script::Symbols));
        assert_eq!(han_for("日本の中", Script::Sc), Script::Jp);
        assert_eq!(han_for("中文", Script::Tc), Script::Tc);
        assert_eq!(Script::from_name("devanagari"), Some(Script::Devanagari));
    }
}
