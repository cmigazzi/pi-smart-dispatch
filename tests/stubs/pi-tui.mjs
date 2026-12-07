export class Text {
  constructor(text) {
    this.text = text;
  }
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
