/**
 * OB-55: a wiki page's name from its title, by the same rule the Hub uses (OB-21
 * `slugify`): lowercase letters, digits and dashes, at most 80 characters. Kept in the wiki's
 * own module because the wiki screen and its `[[wikilinks]]` both need it; the Hub's store is
 * the source of the real slug and this only has to agree with it.
 */
export function slugOf(title: string): string {
  return title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
}
