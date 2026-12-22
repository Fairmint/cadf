/** Control characters shown as `?`: a feed's text must not steer the terminal it is printed on. */
export function printable(text: string): string {
  return text.replace(/\p{Cc}|\p{Cf}/gu, "?");
}
