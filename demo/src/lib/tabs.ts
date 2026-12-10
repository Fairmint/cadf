/** The page's tabs, and which one a URL hash names. */
export const TABS = ["metrics", "code"] as const;
export type TabId = (typeof TABS)[number];

/** The tab `hash` names, or null when it names none. */
export function tabFromHash(hash: string): TabId | null {
  const id = hash.replace(/^#/, "");
  return TABS.find((t) => t === id) ?? null;
}
