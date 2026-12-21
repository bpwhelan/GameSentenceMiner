use crate::recognizer::words::has_any_rtl;
use crate::tables::bidi::{BIDI_BRACKET, BIDI_CLASS, BIDI_MIRROR};

const KL: u8 = 0;
const KR: u8 = 1;
const KEN: u8 = 2;
const KES: u8 = 3;
const KET: u8 = 4;
const KAN: u8 = 5;
const KCS: u8 = 6;
const KB: u8 = 7;
const KS: u8 = 8;
const KWS: u8 = 9;
const KON: u8 = 10;
const KLRE: u8 = 11;
const KLRO: u8 = 12;
const KAL: u8 = 13;
const KRLE: u8 = 14;
const KRLO: u8 = 15;
const KPDF: u8 = 16;
const KNSM: u8 = 17;
const KBN: u8 = 18;
const KFSI: u8 = 19;
const KLRI: u8 = 20;
const KRLI: u8 = 21;
const KPDI: u8 = 22;
const KENL: u8 = 23;
const KENR: u8 = 24;

fn find_row(table: &[u32], n: usize, cp: u32) -> Option<usize> {
    let mut lo = 0usize;
    let mut hi = table.len() / n;
    while lo < hi {
        let mid = (lo + hi) / 2;
        if table[mid * n] < cp {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo < table.len() / n && table[lo * n] == cp {
        Some(lo * n)
    } else {
        None
    }
}

fn class_of(cp: u32) -> u8 {
    let mut lo = 0usize;
    let mut hi = BIDI_CLASS.len() / 3;
    while lo < hi {
        let mid = (lo + hi) / 2;
        if BIDI_CLASS[mid * 3 + 1] < cp {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo == BIDI_CLASS.len() / 3 || BIDI_CLASS[lo * 3] > cp {
        return KL;
    }
    let c = BIDI_CLASS[lo * 3 + 2] as u8;
    if matches!(c, KLRE | KLRO | KRLE | KRLO | KPDF) {
        return KBN;
    }
    if matches!(c, KFSI | KLRI | KRLI | KPDI) {
        return KON;
    }
    c
}

pub fn bidi_mirror_glyph(cp: u32) -> u32 {
    if let Some(r) = find_row(BIDI_MIRROR, 2, cp) {
        return BIDI_MIRROR[r + 1];
    }
    cp
}

const fn flag(c: u8) -> u32 {
    1u32 << (c as u32)
}

const MASK_LTR: u32 = flag(KL)
    | flag(KEN)
    | flag(KENL)
    | flag(KENR)
    | flag(KAN)
    | flag(KLRE)
    | flag(KLRO)
    | flag(KLRI);
const MASK_RTL: u32 = flag(KR) | flag(KAL) | flag(KRLE) | flag(KRLO) | flag(KRLI);
const MASK_BN_EXPLICIT: u32 =
    flag(KBN) | flag(KLRE) | flag(KLRO) | flag(KRLE) | flag(KRLO) | flag(KPDF);
const MASK_BS: u32 = flag(KB) | flag(KS);
const MASK_ISO: u32 = flag(KLRI) | flag(KRLI) | flag(KFSI) | flag(KPDI);
const MASK_WS: u32 = MASK_BS | flag(KWS) | MASK_BN_EXPLICIT | MASK_ISO;
const MASK_POSSIBLE_N: u32 = flag(KON) | flag(KCS) | flag(KES) | flag(KET) | MASK_WS;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Default,
    InverseLikeDirect,
}

struct Opening {
    position: usize,
    match_cp: i32,
    context_pos: usize,
    flags: u8,
    context_dir: u8,
}

struct Brackets<'a> {
    text: &'a [u32],
    level: usize,
    openings: Vec<Opening>,
    last_strong: u8,
    last_base: u8,
    context_dir: u8,
    context_pos: usize,
}

impl<'a> Brackets<'a> {
    const FOUND_L: u8 = 1;
    const FOUND_R: u8 = 2;

    fn new(text: &'a [u32], level: usize) -> Self {
        let dir = (level & 1) as u8;
        Self {
            text,
            level,
            openings: Vec::new(),
            last_strong: dir,
            last_base: dir,
            context_dir: dir,
            context_pos: 0,
        }
    }

    fn add_opening(&mut self, match_cp: i32, pos: usize) {
        self.openings.push(Opening {
            position: pos,
            match_cp,
            context_pos: self.context_pos,
            flags: 0,
            context_dir: self.context_dir,
        });
    }

    fn fix_n0c(&mut self, opening_index: usize, new_prop_pos: usize, new_prop: u8, props: &mut [u8]) {
        let mut k = opening_index + 1;
        while k < self.openings.len() {
            let q_match = self.openings[k].match_cp;
            let q_context_pos = self.openings[k].context_pos;
            let q_pos = self.openings[k].position;
            let q_context_dir = self.openings[k].context_dir;
            if q_match >= 0 {
                k += 1;
                continue;
            }
            if new_prop_pos < q_context_pos {
                break;
            }
            if new_prop_pos >= q_pos {
                k += 1;
                continue;
            }
            if new_prop == q_context_dir {
                break;
            }
            let opening_pos = q_pos;
            let closing_pos = (-q_match) as usize;
            props[opening_pos] = new_prop;
            props[closing_pos] = new_prop;
            self.openings[k].match_cp = 0;
            self.fix_n0c(k, opening_pos, new_prop, props);
            self.fix_n0c(k, closing_pos, new_prop, props);
            k += 1;
        }
    }

    fn process_closing(&mut self, open_idx: usize, pos: usize, props: &mut [u8]) -> u8 {
        let o_flags = self.openings[open_idx].flags;
        let o_context_dir = self.openings[open_idx].context_dir;
        let opening_pos = self.openings[open_idx].position;
        let direction = (self.level & 1) as u8;
        let mut stable = true;
        let new_prop = if (direction == 0 && (o_flags & Self::FOUND_L) != 0)
            || (direction == 1 && (o_flags & Self::FOUND_R) != 0)
        {
            direction
        } else if (o_flags & (Self::FOUND_L | Self::FOUND_R)) != 0 {
            stable = open_idx == 0;
            if direction != o_context_dir {
                o_context_dir
            } else {
                direction
            }
        } else {
            self.openings.truncate(open_idx);
            return KON;
        };
        props[opening_pos] = new_prop;
        props[pos] = new_prop;
        self.fix_n0c(open_idx, opening_pos, new_prop, props);
        if stable {
            self.openings.truncate(open_idx);
            while self
                .openings
                .last()
                .is_some_and(|l| l.position == opening_pos)
            {
                self.openings.pop();
            }
        } else {
            self.openings[open_idx].match_cp = -(pos as i32);
            let mut k = open_idx as isize - 1;
            while k >= 0 && self.openings[k as usize].position == opening_pos {
                self.openings[k as usize].match_cp = 0;
                k -= 1;
            }
            let mut k = open_idx + 1;
            while k < self.openings.len() {
                if self.openings[k].position >= pos {
                    break;
                }
                if self.openings[k].match_cp > 0 {
                    self.openings[k].match_cp = 0;
                }
                k += 1;
            }
        }
        new_prop
    }

    fn process_char(&mut self, pos: usize, props: &mut [u8]) {
        let prop = props[pos];
        if prop == KON {
            let mut c = self.text[pos];
            let mut idx = self.openings.len() as isize - 1;
            while idx >= 0 {
                let ui = idx as usize;
                idx -= 1;
                if self.openings[ui].match_cp != c as i32 {
                    continue;
                }
                let np = self.process_closing(ui, pos, props);
                if np == KON {
                    c = 0;
                    break;
                }
                self.last_base = KON;
                self.context_dir = np;
                self.context_pos = pos;
                return;
            }
            if c != 0
                && let Some(r) = find_row(BIDI_BRACKET, 3, c)
                && BIDI_BRACKET[r + 2] == 1
            {
                let pair = BIDI_BRACKET[r + 1];
                if pair == 0x232A {
                    self.add_opening(0x3009, pos);
                } else if pair == 0x3009 {
                    self.add_opening(0x232A, pos);
                }
                self.add_opening(pair as i32, pos);
            }
        }
        let new_prop = if prop <= KR || prop == KAL {
            let np = if prop == KL { KL } else { KR };
            self.last_base = prop;
            self.last_strong = prop;
            self.context_dir = np;
            self.context_pos = pos;
            np
        } else if prop == KEN {
            self.last_base = KEN;
            let np = if self.last_strong == KL {
                props[pos] = KENL;
                self.context_dir = KL;
                KL
            } else {
                props[pos] = if self.last_strong == KAL { KAN } else { KENR };
                self.context_dir = KR;
                KR
            };
            self.context_pos = pos;
            np
        } else if prop == KAN {
            self.last_base = KAN;
            self.context_dir = KR;
            self.context_pos = pos;
            KR
        } else if prop == KNSM {
            let np = self.last_base;
            if np == KON {
                props[pos] = np;
            }
            np
        } else {
            self.last_base = prop;
            prop
        };
        if new_prop <= KR || new_prop == KAL {
            let f = if new_prop == KL {
                Self::FOUND_L
            } else {
                Self::FOUND_R
            };
            for o in &mut self.openings {
                if pos > o.position {
                    o.flags |= f;
                }
            }
        }
    }
}

const fn s5(action: u8, state: u8) -> u8 {
    state + (action << 5)
}
const fn s4(action: u8, state: u8) -> u8 {
    state + (action << 4)
}

const DIR_PROP_L: u8 = 0;
const DIR_PROP_R: u8 = 1;
const DIR_PROP_EN: u8 = 2;
const DIR_PROP_AN: u8 = 3;
const DIR_PROP_ON: u8 = 4;
const DIR_PROP_S: u8 = 5;
const DIR_PROP_B: u8 = 6;

const GROUP_PROP: [u8; 25] = [
    0, 1, 2, 7, 8, 3, 9, 6, 5, 4, 4, 10, 10, 12, 10, 10, 10, 11, 10, 4, 4, 4, 4, 13, 14,
];

const IMP_TAB_PROPS: [[u8; 16]; 24] = [
    [1, 2, 4, 5, 7, 15, 17, 7, 9, 7, 0, 7, 3, 18, 21, DIR_PROP_ON],
    [1, s5(1, 2), s5(1, 4), s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(1, 7), s5(1, 9), s5(1, 7), 1, 1, s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_L],
    [s5(1, 1), 2, s5(1, 4), s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(1, 7), s5(1, 9), s5(1, 7), 2, 2, s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_R],
    [s5(1, 1), s5(1, 2), s5(1, 6), s5(1, 6), s5(1, 8), s5(1, 16), s5(1, 17), s5(1, 8), s5(1, 8), s5(1, 8), 3, 3, 3, s5(1, 18), s5(1, 21), DIR_PROP_R],
    [s5(1, 1), s5(1, 2), 4, s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(2, 10), 11, s5(2, 10), 4, 4, s5(1, 3), 18, 21, DIR_PROP_EN],
    [s5(1, 1), s5(1, 2), s5(1, 4), 5, s5(1, 7), s5(1, 15), s5(1, 17), s5(1, 7), s5(1, 9), s5(2, 12), 5, 5, s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_AN],
    [s5(1, 1), s5(1, 2), 6, 6, s5(1, 8), s5(1, 16), s5(1, 17), s5(1, 8), s5(1, 8), s5(2, 13), 6, 6, s5(1, 3), 18, 21, DIR_PROP_AN],
    [s5(1, 1), s5(1, 2), s5(1, 4), s5(1, 5), 7, s5(1, 15), s5(1, 17), 7, s5(2, 14), 7, 7, 7, s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_ON],
    [s5(1, 1), s5(1, 2), s5(1, 6), s5(1, 6), 8, s5(1, 16), s5(1, 17), 8, 8, 8, 8, 8, s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_ON],
    [s5(1, 1), s5(1, 2), 4, s5(1, 5), 7, s5(1, 15), s5(1, 17), 7, 9, 7, 9, 9, s5(1, 3), 18, 21, DIR_PROP_ON],
    [s5(3, 1), s5(3, 2), 4, s5(3, 5), s5(4, 7), s5(3, 15), s5(3, 17), s5(4, 7), s5(4, 14), s5(4, 7), 10, s5(4, 7), s5(3, 3), 18, 21, DIR_PROP_EN],
    [s5(1, 1), s5(1, 2), 4, s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(1, 7), 11, s5(1, 7), 11, 11, s5(1, 3), 18, 21, DIR_PROP_EN],
    [s5(3, 1), s5(3, 2), s5(3, 4), 5, s5(4, 7), s5(3, 15), s5(3, 17), s5(4, 7), s5(4, 14), s5(4, 7), 12, s5(4, 7), s5(3, 3), s5(3, 18), s5(3, 21), DIR_PROP_AN],
    [s5(3, 1), s5(3, 2), 6, 6, s5(4, 8), s5(3, 16), s5(3, 17), s5(4, 8), s5(4, 8), s5(4, 8), 13, s5(4, 8), s5(3, 3), 18, 21, DIR_PROP_AN],
    [s5(1, 1), s5(1, 2), s5(4, 4), s5(1, 5), 7, s5(1, 15), s5(1, 17), 7, 14, 7, 14, 14, s5(1, 3), s5(4, 18), s5(4, 21), DIR_PROP_ON],
    [s5(1, 1), s5(1, 2), s5(1, 4), s5(1, 5), s5(1, 7), 15, s5(1, 17), s5(1, 7), s5(1, 9), s5(1, 7), 15, s5(1, 7), s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_S],
    [s5(1, 1), s5(1, 2), s5(1, 6), s5(1, 6), s5(1, 8), 16, s5(1, 17), s5(1, 8), s5(1, 8), s5(1, 8), 16, s5(1, 8), s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_S],
    [s5(1, 1), s5(1, 2), s5(1, 4), s5(1, 5), s5(1, 7), s5(1, 15), 17, s5(1, 7), s5(1, 9), s5(1, 7), 17, s5(1, 7), s5(1, 3), s5(1, 18), s5(1, 21), DIR_PROP_B],
    [s5(1, 1), s5(1, 2), 18, s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(2, 19), 20, s5(2, 19), 18, 18, s5(1, 3), 18, 21, DIR_PROP_L],
    [s5(3, 1), s5(3, 2), 18, s5(3, 5), s5(4, 7), s5(3, 15), s5(3, 17), s5(4, 7), s5(4, 14), s5(4, 7), 19, s5(4, 7), s5(3, 3), 18, 21, DIR_PROP_L],
    [s5(1, 1), s5(1, 2), 18, s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(1, 7), 20, s5(1, 7), 20, 20, s5(1, 3), 18, 21, DIR_PROP_L],
    [s5(1, 1), s5(1, 2), 21, s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(2, 22), 23, s5(2, 22), 21, 21, s5(1, 3), 18, 21, DIR_PROP_AN],
    [s5(3, 1), s5(3, 2), 21, s5(3, 5), s5(4, 7), s5(3, 15), s5(3, 17), s5(4, 7), s5(4, 14), s5(4, 7), 22, s5(4, 7), s5(3, 3), 18, 21, DIR_PROP_AN],
    [s5(1, 1), s5(1, 2), 21, s5(1, 5), s5(1, 7), s5(1, 15), s5(1, 17), s5(1, 7), 23, s5(1, 7), 23, 23, s5(1, 3), 18, 21, DIR_PROP_AN],
];

const IMP_TAB_L_DEFAULT: &[[u8; 8]] = &[
    [0, 1, 0, 2, 0, 0, 0, 0],
    [0, 1, 3, 3, s4(1, 4), s4(1, 4), 0, 1],
    [0, 1, 0, 2, s4(1, 5), s4(1, 5), 0, 2],
    [0, 1, 3, 3, s4(1, 4), s4(1, 4), 0, 2],
    [0, s4(2, 1), s4(3, 3), s4(3, 3), 4, 4, 0, 0],
    [0, s4(2, 1), 0, s4(3, 2), 5, 5, 0, 0],
];

const IMP_TAB_R_DEFAULT: &[[u8; 8]] = &[
    [1, 0, 2, 2, 0, 0, 0, 0],
    [1, 0, 1, 3, s4(1, 4), s4(1, 4), 0, 1],
    [1, 0, 2, 2, 0, 0, 0, 1],
    [1, 0, 1, 3, 5, 5, 0, 1],
    [s4(2, 1), 0, s4(2, 1), 3, 4, 4, 0, 0],
    [1, 0, 1, 3, 5, 5, 0, 0],
];

const IMP_TAB_R_INVERSE_LIKE_DIRECT: &[[u8; 8]] = &[
    [1, 0, 2, 2, 0, 0, 0, 0],
    [1, 0, 1, 2, s4(1, 3), s4(1, 3), 0, 1],
    [1, 0, 2, 2, 0, 0, 0, 1],
    [s4(2, 1), s4(3, 0), 6, 4, 3, 3, s4(3, 0), 0],
    [s4(2, 1), s4(3, 0), 6, 4, 5, 5, s4(3, 0), 3],
    [s4(2, 1), s4(3, 0), 6, 4, 5, 5, s4(3, 0), 2],
    [s4(2, 1), s4(3, 0), 6, 4, 3, 3, s4(3, 0), 1],
];

const IMP_ACT0: &[u8] = &[0, 1, 2, 3, 4];
const IMP_ACT1: &[u8] = &[0, 1, 13, 14];

struct LevState {
    tab: &'static [[u8; 8]],
    act: &'static [u8],
    start_on: isize,
    state: usize,
    run_level: usize,
}

impl LevState {
    fn process_property_seq(&mut self, prop: u8, start0: usize, limit: usize, levels: &mut [u8]) {
        let mut start = start0 as isize;
        let cell = self.tab[self.state][prop as usize];
        self.state = (cell & 0x0F) as usize;
        let action = self.act[(cell >> 4) as usize];
        let add_level = self.tab[self.state][7] as usize;
        match action {
            1 => self.start_on = start0 as isize,
            2 => start = self.start_on,
            3 => {
                if self.start_on >= 0 && (self.start_on as usize) < start0 {
                    for lv in &mut levels[self.start_on as usize..start0] {
                        *lv = (self.run_level + 1) as u8;
                    }
                }
            }
            4 => {
                if self.start_on >= 0 && (self.start_on as usize) < start0 {
                    for lv in &mut levels[self.start_on as usize..start0] {
                        *lv = (self.run_level + 2) as u8;
                    }
                }
            }
            13 => {
                let level = self.run_level as u8;
                let mut k = start0 as isize - 1;
                while k >= self.start_on && k >= 0 {
                    if levels[k as usize] == level + 3 {
                        while k >= 0 && levels[k as usize] == level + 3 {
                            levels[k as usize] -= 2;
                            k -= 1;
                        }
                        while k >= 0 && levels[k as usize] == level {
                            k -= 1;
                        }
                    }
                    if k < 0 {
                        break;
                    }
                    if levels[k as usize] == level + 2 {
                        levels[k as usize] = level;
                    } else {
                        levels[k as usize] = level + 1;
                    }
                    k -= 1;
                }
            }
            14 => {
                let level = (self.run_level + 1) as u8;
                let mut k = start0 as isize - 1;
                while k >= self.start_on && k >= 0 {
                    if levels[k as usize] > level {
                        levels[k as usize] -= 2;
                    }
                    k -= 1;
                }
            }
            _ => {}
        }
        if add_level != 0 || start < start0 as isize {
            let level = (self.run_level + add_level) as u8;
            let from = start.max(0) as usize;
            for lv in &mut levels[from..limit] {
                *lv = level;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Direction {
    Ltr,
    Rtl,
    Mixed,
}

fn resolve_levels(text: &[u32], para: usize, mode: Mode) -> (Direction, Vec<u8>) {
    let n = text.len();
    let mut props = vec![0u8; n];
    let mut flags = 0u32;
    let mut last_arabic_pos: isize = -1;
    for i in 0..n {
        props[i] = class_of(text[i]);
        flags |= flag(props[i]);
        if props[i] == KAL {
            last_arabic_pos = i as isize;
        }
    }
    flags |= flag(if (para & 1) != 0 { KR } else { KL });
    let mut levels = vec![para as u8; n];
    if !((flags & MASK_RTL) != 0 || ((flags & flag(KAN)) != 0 && (flags & MASK_POSSIBLE_N) != 0)) {
        return (Direction::Ltr, levels);
    }
    if (flags & MASK_LTR) == 0 {
        return (Direction::Rtl, levels);
    }
    if mode == Mode::Default {
        let mut brackets = Brackets::new(text, para);
        for i in 0..n {
            if props[i] != KBN && props[i] != KB {
                brackets.process_char(i, &mut props);
            }
        }
    }
    let (tab, act) = if (para & 1) != 0 {
        if mode == Mode::Default {
            (IMP_TAB_R_DEFAULT, IMP_ACT0)
        } else {
            (IMP_TAB_R_INVERSE_LIKE_DIRECT, IMP_ACT1)
        }
    } else {
        (IMP_TAB_L_DEFAULT, IMP_ACT0)
    };
    let mut ls = LevState {
        tab,
        act,
        start_on: -1,
        state: 0,
        run_level: para,
    };
    let sor = (para & 1) as u8;
    let eor = sor;
    let inverse_rtl = last_arabic_pos > 0 && (para & 1) != 0 && mode == Mode::InverseLikeDirect;
    let mut start1 = 0usize;
    let mut start2 = 0usize;
    let mut state_imp = if n > 0 && props[0] == KNSM {
        1 + sor as usize
    } else {
        0
    };
    ls.process_property_seq(sor, 0, 0, &mut levels);
    let mut next_strong_prop = KR;
    let mut next_strong_pos: isize = -1;
    for i in 0..=n {
        let gprop = if i >= n {
            eor
        } else {
            let mut prop = props[i];
            if inverse_rtl {
                if prop == KAL {
                    prop = KR;
                } else if prop == KEN {
                    if next_strong_pos <= i as isize {
                        next_strong_prop = KR;
                        next_strong_pos = n as isize;
                        for (j, &pj) in props.iter().enumerate().skip(i + 1) {
                            if pj == KL || pj == KR || pj == KAL {
                                next_strong_prop = pj;
                                next_strong_pos = j as isize;
                                break;
                            }
                        }
                    }
                    if next_strong_prop == KAL {
                        prop = KAN;
                    }
                }
            }
            GROUP_PROP[prop as usize]
        };
        let old_state_imp = state_imp;
        let cell = IMP_TAB_PROPS[old_state_imp][gprop as usize];
        state_imp = (cell & 0x1F) as usize;
        let mut action = (cell >> 5) as usize;
        if i == n && action == 0 {
            action = 1;
        }
        if action != 0 {
            let res = IMP_TAB_PROPS[old_state_imp][15];
            match action {
                1 => {
                    ls.process_property_seq(res, start1, i, &mut levels);
                    start1 = i;
                }
                2 => {
                    start2 = i;
                }
                3 => {
                    ls.process_property_seq(res, start1, start2, &mut levels);
                    ls.process_property_seq(DIR_PROP_ON, start2, i, &mut levels);
                    start1 = i;
                }
                4 => {
                    ls.process_property_seq(res, start1, start2, &mut levels);
                    start1 = start2;
                    start2 = i;
                }
                _ => {}
            }
        }
    }
    ls.process_property_seq(eor, n, n, &mut levels);
    if (flags & MASK_WS) != 0 {
        let mut i = n;
        while i > 0 {
            while i > 0 {
                i -= 1;
                if (flag(props[i]) & MASK_WS) == 0 {
                    break;
                }
                levels[i] = para as u8;
            }
            while i > 0 {
                i -= 1;
                let f = flag(props[i]);
                if (f & MASK_BN_EXPLICIT) != 0 {
                    levels[i] = levels[i + 1];
                } else if (f & MASK_BS) != 0 {
                    levels[i] = para as u8;
                    break;
                }
            }
        }
    }
    (Direction::Mixed, levels)
}

fn visual_order(level: &[u8]) -> Vec<usize> {
    let n = level.len();
    let mut order: Vec<usize> = (0..n).collect();
    let mut max_level = 0usize;
    let mut min_odd = 1000usize;
    for &l in level {
        max_level = max_level.max(l as usize);
        if (l & 1) != 0 {
            min_odd = min_odd.min(l as usize);
        }
    }
    let mut lv = max_level;
    while lv >= min_odd && lv >= 1 {
        let mut i = 0usize;
        while i < n {
            if (level[order[i]] as usize) < lv {
                i += 1;
                continue;
            }
            let mut j = i;
            while j < n && (level[order[j]] as usize) >= lv {
                j += 1;
            }
            order[i..j].reverse();
            i = j;
        }
        lv -= 1;
    }
    order
}

fn write_reordered(
    cps: &[u32],
    level: &[u8],
    keep_base_combining: bool,
    mirroring: bool,
) -> Vec<u32> {
    let n = cps.len();
    let mut out = Vec::with_capacity(n);
    let mut runs = Vec::new();
    let mut i = 0usize;
    while i < n {
        let mut j = i;
        while j < n && level[j] == level[i] {
            j += 1;
        }
        runs.push((i, j, level[i]));
        i = j;
    }
    let run_levels: Vec<u8> = runs.iter().map(|r| r.2).collect();
    for r in visual_order(&run_levels) {
        let (start, mut end, lv) = runs[r];
        if (lv & 1) == 0 {
            out.extend_from_slice(&cps[start..end]);
            continue;
        }
        while end > start {
            let mut k = end - 1;
            if keep_base_combining {
                while k > start && class_of(cps[k]) == KNSM {
                    k -= 1;
                }
            }
            out.push(if mirroring {
                bidi_mirror_glyph(cps[k])
            } else {
                cps[k]
            });
            out.extend_from_slice(&cps[k + 1..end]);
            end = k;
        }
    }
    out
}

fn cps_to_string(cps: &[u32]) -> String {
    cps.iter()
        .map(|&c| char::from_u32(c).unwrap_or('\u{FFFD}'))
        .collect()
}

pub fn code_points(s: &str) -> Vec<u32> {
    s.chars().map(|c| c as u32).collect()
}

fn convert(
    text: &str,
    para: usize,
    mode: Mode,
    keep_base_combining: bool,
    mirroring: bool,
) -> (String, Vec<usize>) {
    let cps = code_points(text);
    let n = cps.len();
    let (dir, level) = resolve_levels(&cps, para, mode);
    let mut map: Vec<usize> = (0..n).collect();
    if dir == Direction::Ltr {
        return (text.to_owned(), map);
    }
    let visual = visual_order(&level);
    for (j, &v) in visual.iter().enumerate() {
        map[v] = j;
    }
    let reordered = write_reordered(&cps, &level, keep_base_combining, mirroring);
    (cps_to_string(&reordered), map)
}

pub fn symbols_visual_to_logical(symbols: &[String], base_dir_rtl: bool) -> (String, Vec<i32>) {
    let mut display = String::new();
    for s in symbols {
        let para = if base_dir_rtl && has_any_rtl(s) { 1 } else { 0 };
        let (part, _) = convert(s, para, Mode::Default, true, false);
        display.push_str(&part);
    }
    let para = if base_dir_rtl && has_any_rtl(&display) {
        1
    } else {
        0
    };
    let (text, map) = convert(&display, para, Mode::InverseLikeDirect, true, false);
    let bytes = text.as_bytes();
    let mut cp_offset = Vec::new();
    for (i, &b) in bytes.iter().enumerate() {
        if (b & 0xC0) != 0x80 {
            cp_offset.push(i);
        }
    }
    let mut offsets = vec![-1i32; symbols.len()];
    let mut cp = 0usize;
    for (k, s) in symbols.iter().enumerate() {
        if s.is_empty() {
            continue;
        }
        let mut first = bytes.len();
        for _ in s.chars() {
            if cp < map.len() {
                first = first.min(map[cp]);
            }
            cp += 1;
        }
        if first >= cp_offset.len() {
            continue;
        }
        let off = cp_offset[first];
        let sb = s.as_bytes();
        if off + sb.len() <= bytes.len() && &bytes[off..off + sb.len()] == sb {
            offsets[k] = off as i32;
        }
    }
    (text, offsets)
}

pub fn mirror_rtl_text(text: &str) -> String {
    if !has_any_rtl(text) {
        return text.to_owned();
    }
    let (converted, map) = convert(text, 1, Mode::InverseLikeDirect, false, true);
    let cps = code_points(&converted);
    let out: Vec<u32> = map.into_iter().map(|i| cps[i]).collect();
    cps_to_string(&out)
}
