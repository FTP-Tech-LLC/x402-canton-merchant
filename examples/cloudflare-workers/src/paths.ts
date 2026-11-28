// Origins read some paths differently from the x402 route matcher: one server
// decodes "%2F" and resolves "..", another drops ";params", a Windows server trims
// a trailing dot or space or reads "name::$DATA" as the file. /x/..%2Fpremium/secret
// could then skip the paywall and still reach the paid resource.
//
// foldings() returns what a server might reduce a path to. The Worker refuses a
// request when one of those forms picks a different route than the path itself, and
// lets every other path through untouched (an id with "%2F" in it stays usable).

/** One or two rounds of folding, without the input itself. */
export function foldings(pathname: string): string[] {
  const once = fold(pathname);
  const twice = fold(once);
  return [...new Set([once, twice])].filter((p) => p !== pathname);
}

export function fold(pathname: string): string {
  const parts: string[] = [];
  for (const segment of pathname.split("/")) {
    let s = segment;
    try {
      s = decodeURIComponent(segment);
    } catch {
      // a stray "%" stays as it is
    }
    s = s.normalize("NFKC");
    const nul = s.indexOf("\0");
    if (nul >= 0) s = s.slice(0, nul);
    for (let piece of s.split(/[\\/]/)) {
      piece = piece.replace(/;.*$/s, "").replace(/:+\$data$/i, "");
      if (piece !== "." && piece !== "..") piece = piece.replace(/[. ]+$/, "");
      if (piece === "" || piece === ".") continue;
      if (piece === "..") {
        parts.pop();
        continue;
      }
      parts.push(piece);
    }
  }
  return `/${parts.join("/")}`;
}
