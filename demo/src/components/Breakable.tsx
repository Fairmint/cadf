import { Fragment } from "react";

/** The pieces of a long key or id, each ending after a separator (`_ . : / , = -`). */
export function breakPoints(value: string): string[] {
  return value.match(/[^_.:/,=-]*(?:[_.:/,=-]+|$)/g)?.filter((part) => part !== "") ?? [value];
}

/**
 * A long key or id that wraps after its separators (a `<wbr>` after each `_`,
 * `.`, `:` and the like) instead of inside a word. The text is unchanged: it
 * copies as it is. Put it inside a `Code`.
 */
export function Breakable({ value }: { value: string }) {
  let start = 0;
  return breakPoints(value).map((text) => {
    const at = start;
    start += text.length;
    return (
      <Fragment key={at}>
        {text}
        {start < value.length ? <wbr /> : null}
      </Fragment>
    );
  });
}
