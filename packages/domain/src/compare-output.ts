/**
 * Trailing newline does not matter. Trailing spaces do not matter.
 * Leading spaces do. `6` is not `6.0`. CRLF equals LF.
 */
export function normalizeOutput(value: string): string {
  const lf = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutTrailingWhitespace = lf
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
  if (withoutTrailingWhitespace.endsWith("\n")) {
    return withoutTrailingWhitespace.slice(0, -1);
  }
  return withoutTrailingWhitespace;
}

export function outputsEqual(actual: string, expected: string): boolean {
  return normalizeOutput(actual) === normalizeOutput(expected);
}
