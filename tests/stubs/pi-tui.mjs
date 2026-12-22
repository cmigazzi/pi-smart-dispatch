export class Text {
  constructor(text, paddingX = 0, paddingY = 0) {
    this.text = text;
    this.paddingX = paddingX;
    this.paddingY = paddingY;
  }
  render(width) {
    return wrapTextWithAnsi(this.text, width);
  }
  invalidate() {}
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

export function visibleWidth(text) {
  return [...stripAnsi(text)].length;
}

export function truncateToWidth(text, maxWidth, ellipsis = "...", pad = false) {
  if (maxWidth <= 0) return "";
  const plain = stripAnsi(text);
  if ([...plain].length <= maxWidth) {
    return pad ? text + " ".repeat(Math.max(0, maxWidth - [...plain].length)) : text;
  }
  const ell = ellipsis ?? "...";
  const keep = Math.max(0, maxWidth - [...ell].length);
  const kept = [...text].slice(0, keep).join("");
  // Faithful to real @earendil-works/pi-tui truncateToWidth (finalizeTruncatedResult):
  // it wraps the ellipsis in \x1b[0m full SGR resets, even for plain input.
  const truncated = kept + "\x1b[0m" + ell + "\x1b[0m";
  return pad ? truncated + " ".repeat(Math.max(0, maxWidth - keep - [...ell].length)) : truncated;
}

// Hard-wraps on visible columns (the real wrapTextWithAnsi also breaks on word boundaries) but is faithful on
// the parts viewers rely on: "\n" starts a new line, ANSI SGR codes are zero-width and the active style is
// re-applied after each break.
export function wrapTextWithAnsi(text, width) {
  const max = Math.max(1, Math.floor(width));
  const lines = [];
  for (const raw of String(text).split("\n")) {
    let cur = "";
    let col = 0;
    let active = [];
    for (const token of raw.match(/\x1b\[[0-9;]*m|[\s\S]/gu) ?? []) {
      if (token.length > 1) {
        active = token === "\x1b[0m" || token === "\x1b[m" ? [] : [...active, token];
        cur += token;
        continue;
      }
      if (col === max) {
        lines.push(cur + (active.length > 0 ? "\x1b[0m" : ""));
        cur = active.join("");
        col = 0;
      }
      cur += token;
      col++;
    }
    lines.push(cur);
  }
  return lines;
}

const SPECIAL_KEYS = ["escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear", "home", "end", "pageUp", "pageDown", "up", "down", "left", "right"];
const FUNCTION_KEYS = Array.from({ length: 12 }, (_, i) => `f${i + 1}`);
const SYMBOL_KEYS = {
  backtick: "`", hyphen: "-", equals: "=", leftbracket: "[", rightbracket: "]", backslash: "\\", semicolon: ";", quote: "'", comma: ",", period: ".", slash: "/",
  exclamation: "!", at: "@", hash: "#", dollar: "$", percent: "%", caret: "^", ampersand: "&", asterisk: "*", leftparen: "(", rightparen: ")",
  underscore: "_", plus: "+", pipe: "|", tilde: "~", leftbrace: "{", rightbrace: "}", colon: ":", lessthan: "<", greaterthan: ">", question: "?",
};
const modifier = (...mods) => (key) => `${mods.join("+")}+${key}`;

// Same identifiers as the real pi-tui `Key` helper (string ids + modifier builders).
export const Key = Object.freeze({
  ...Object.fromEntries([...SPECIAL_KEYS, ...FUNCTION_KEYS].map((k) => [k, k])),
  ...SYMBOL_KEYS,
  ctrl: modifier("ctrl"),
  shift: modifier("shift"),
  alt: modifier("alt"),
  super: modifier("super"),
  ctrlShift: modifier("ctrl", "shift"),
  shiftCtrl: modifier("shift", "ctrl"),
  ctrlAlt: modifier("ctrl", "alt"),
  altCtrl: modifier("alt", "ctrl"),
  shiftAlt: modifier("shift", "alt"),
  altShift: modifier("alt", "shift"),
});

// Legacy (non-Kitty) terminal sequences, as matched by the real implementation.
const LEGACY_SEQUENCES = {
  up: ["\x1b[A", "\x1bOA"],
  down: ["\x1b[B", "\x1bOB"],
  right: ["\x1b[C", "\x1bOC"],
  left: ["\x1b[D", "\x1bOD"],
  home: ["\x1b[H", "\x1b[1~", "\x1b[7~", "\x1bOH"],
  end: ["\x1b[F", "\x1b[4~", "\x1b[8~", "\x1bOF"],
  pageUp: ["\x1b[5~", "\x1b[[5~"],
  pageDown: ["\x1b[6~", "\x1b[[6~"],
  insert: ["\x1b[2~"],
  delete: ["\x1b[3~"],
  clear: ["\x1b[E", "\x1bOE"],
  enter: ["\r", "\n", "\x1bOM"],
  return: ["\r", "\n", "\x1bOM"],
  escape: ["\x1b"],
  esc: ["\x1b"],
  tab: ["\t"],
  space: [" "],
  backspace: ["\x7f", "\b"],
};

export function matchesKey(data, keyId) {
  const parts = String(keyId).split("+");
  const key = parts.length > 1 && parts.at(-1) === "" ? "+" : parts.pop();
  const mods = new Set(parts.filter(Boolean));
  if (mods.size === 0) {
    if (key in LEGACY_SEQUENCES) return LEGACY_SEQUENCES[key].includes(data);
    return key.length === 1 && data === key;
  }
  const isLetter = key.length === 1 && key >= "a" && key <= "z";
  if (mods.size === 1 && mods.has("ctrl") && isLetter) return data === String.fromCharCode(key.charCodeAt(0) - 96);
  if (mods.size === 1 && mods.has("shift")) {
    if (key === "tab") return data === "\x1b[Z";
    return isLetter && data === key.toUpperCase();
  }
  if (mods.size === 1 && mods.has("alt")) return key.length === 1 && data === `\x1b${key}`;
  return false;
}
