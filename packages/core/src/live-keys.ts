/**
 * Physical keys for the live view: `KeyboardEvent.code` to the PC keyboard's scan code (set 1). `0xE0xx` are the
 * extended keys (arrows, Home, right Ctrl, …): without that mark Windows takes them for the numeric keypad, and
 * Shift+arrow stops selecting while Num Lock is on.
 */
const letters: Record<string, number> = {
  Q: 0x10, W: 0x11, E: 0x12, R: 0x13, T: 0x14, Y: 0x15, U: 0x16, I: 0x17, O: 0x18, P: 0x19,
  A: 0x1E, S: 0x1F, D: 0x20, F: 0x21, G: 0x22, H: 0x23, J: 0x24, K: 0x25, L: 0x26,
  Z: 0x2C, X: 0x2D, C: 0x2E, V: 0x2F, B: 0x30, N: 0x31, M: 0x32,
}

export const scanCodes: Readonly<Record<string, number>> = {
  Escape: 0x01, Minus: 0x0C, Equal: 0x0D, Backspace: 0x0E, Tab: 0x0F, BracketLeft: 0x1A, BracketRight: 0x1B, Enter: 0x1C,
  ControlLeft: 0x1D, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2A, Backslash: 0x2B, Comma: 0x33, Period: 0x34,
  Slash: 0x35, ShiftRight: 0x36, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3A, NumLock: 0x45, ScrollLock: 0x46,
  IntlBackslash: 0x56, IntlRo: 0x73, IntlYen: 0x7D, KanaMode: 0x70, Convert: 0x79, NonConvert: 0x7B,
  NumpadMultiply: 0x37, NumpadSubtract: 0x4A, NumpadAdd: 0x4E, NumpadDecimal: 0x53,
  Numpad0: 0x52, Numpad1: 0x4F, Numpad2: 0x50, Numpad3: 0x51, Numpad4: 0x4B, Numpad5: 0x4C, Numpad6: 0x4D, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49,
  NumpadEnter: 0xE01C, NumpadDivide: 0xE035, ControlRight: 0xE01D, AltRight: 0xE038,
  Home: 0xE047, ArrowUp: 0xE048, PageUp: 0xE049, ArrowLeft: 0xE04B, ArrowRight: 0xE04D, End: 0xE04F, ArrowDown: 0xE050, PageDown: 0xE051,
  Insert: 0xE052, Delete: 0xE053, MetaLeft: 0xE05B, MetaRight: 0xE05C, ContextMenu: 0xE05D, PrintScreen: 0xE037,
  AudioVolumeMute: 0xE020, AudioVolumeDown: 0xE02E, AudioVolumeUp: 0xE030, MediaTrackNext: 0xE019, MediaTrackPrevious: 0xE010, MediaPlayPause: 0xE022,
  F11: 0x57, F12: 0x58,
  ...Object.fromEntries(Object.entries(letters).map(([letter, code]) => [`Key${letter}`, code])),
  ...Object.fromEntries('1234567890'.split('').map((digit, i) => [`Digit${digit}`, 0x02 + i])),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`F${i + 1}`, 0x3B + i])),
}

/** The scan code of a physical key, and whether it is an extended one. Undefined for a key Windows has no code for. */
export function scanCodeOf(code: string): { scan: number, extended: boolean } | undefined {
  const value = Object.hasOwn(scanCodes, code) ? scanCodes[code]! : undefined
  return value === undefined ? undefined : { scan: value & 0xFF, extended: value > 0xFF }
}
