// Tells which URLs in a text are plain web addresses that may be shown on mobile as they are. This is an allowlist: a URL
// can carry a local path in many spellings (`vscode://file/c%3A/x`, `/@fs//server/share`, a numeric loopback host), so
// whatever is not recognized as harmless stays subject to path scrubbing.

const URL_RE = /\b[a-z][a-z0-9+.-]{0,30}:(?:\/\/|\\\/\\\/)[^\s"'`<>|(),;\]}，。；：！？（）」』】》“”‘’、]+/gi;
const PUBLIC_HOST_RE = /^(?:[a-z0-9-]+\.)+(?!(?:local|localhost|localdomain|internal|intranet|lan|home|corp|test)(?::|$))[a-z]{2,}(?::\d+)?$/i;
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const DRIVE_RE = /(?<![a-z])[a-z][:|]\//i;
const ROOT_RE = /\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes|private|root|srv|usr)(?:\/|$)/i;
// What is glued to the end of a URL match, up to the next URL: `(/data/x)` in `https://host/?f=(/data/x)`
const TAIL_RE = /(?:(?!:\/\/|:\\\/\\\/)\S)*/y;
const NESTED_URL_RE = /(?<![a-z0-9+.-])(?:https?|wss?):\/\/[^&#\s]+/gi;

// Undoes any depth of percent-encoding; null when it is malformed or suspiciously deep, or when slashes come from more than
// one depth: `https://host%2Fhome%2Fx` would otherwise decode into an address whose own path is /home/x.
function decodeFully(s: string): string | null {
  for (let i = 0; i < 5; i++) {
    let next: string;
    try {
      next = decodeURIComponent(s);
    } catch {
      return null;
    }
    if (next === s) return s;
    if (s.includes('/') && next.split('/').length !== s.split('/').length) return null;
    s = next;
  }
  return null;
}

// `url` is already decoded. A public address may use any path of its own made of ordinary segments. Its query and fragment
// may hold another such address but no other slash, since there a path of this machine cannot be told from a harmless one.
function isPlainWebUrl(url: string): boolean {
  const m = /^(?:https?|wss?):\/\/([^/?#]+)([^?#]*)(.*)$/is.exec(url);
  if (!m) return false;
  const [, host, path, extra] = m;
  if (/[\\\0-\x1f]|file:|@fs(?![\w-])|&(?:#\w|sol|bsol)/i.test(url) || /(?<![\p{L}\p{N}_-])\/|\/\.|\$/u.test(path.slice(1)) || DRIVE_RE.test(path)) return false;
  if (LOCAL_HOST_RE.test(host)) return /^[\w./-]*$/.test(path) && !ROOT_RE.test(path) && /^[\w.~=&?#+-]*$/.test(extra);
  if (!PUBLIC_HOST_RE.test(host)) return false;
  let nestedPlain = true;
  const own = extra.replace(NESTED_URL_RE, u => {
    nestedPlain &&= !/[?]/.test(u) && isPlainWebUrl(u);
    return '';
  });
  return nestedPlain && !own.includes('/');
}

/** Runs `scrub` on everything except the plain web addresses in `text`. */
export function scrubAroundWebUrls(text: string, scrub: (part: string) => string): string {
  if (!text.includes('/')) return scrub(text);
  let out = '';
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const raw = m[0].replaceAll('\\/', '/');
    const cut = raw.search(/[?#]/);
    const base = decodeFully(cut < 0 ? raw : raw.slice(0, cut));
    const extra = decodeFully(cut < 0 ? '' : raw.slice(cut));
    TAIL_RE.lastIndex = m.index + m[0].length;
    if (/[\\/]|%[0-9a-f]{2}|&(?:#|sol|bsol)/i.test(TAIL_RE.exec(text)![0])) continue;
    if (base === null || extra === null || !isPlainWebUrl(base + extra)) continue;
    out += scrub(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + scrub(text.slice(last));
}
