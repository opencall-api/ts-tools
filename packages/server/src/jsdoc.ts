/**
 * Extracts JSDoc tags from the first JSDoc block found in a source file.
 *
 * Returns a record mapping tag names to their accumulated values. For tags
 * that can appear multiple times (e.g. @security), values are joined with
 * spaces so they can be split later.
 *
 * Example input:
 * ```
 * /** @op catalog.list:v1
 *  *  @flags sideEffecting
 *  *  @execution sync
 *  *  @timeout 5000
 *  *  @security items:browse
 *  *  @security items:read
 *  *\/
 * ```
 *
 * Returns:
 * ```
 * { op: "catalog.list:v1", flags: "sideEffecting", execution: "sync",
 *   timeout: "5000", security: "items:browse items:read" }
 * ```
 */
export function parseJSDoc(sourceText: string): Record<string, string> {
  const jsdocMatch = sourceText.match(/\/\*\*[\s\S]*?\*\//);
  if (!jsdocMatch) return {};

  const block = jsdocMatch[0];
  const tags: Record<string, string> = {};

  // The gap before a value must not cross a line break. If it did, a tag with
  // no value would take the next line as its value, and hide that line's tag.
  const tagPattern = /@(\w+)(?:[^\S\r\n]+(.*?))?(?:\s*\*\/|\s*$)/gm;
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(block)) !== null) {
    const tagName = match[1]!;
    const tagValue = (match[2] ?? "").replace(/\s*\*?\s*$/, "").trim();

    if (tagName in tags) {
      tags[tagName] = `${tags[tagName]} ${tagValue}`;
    } else {
      tags[tagName] = tagValue;
    }
  }

  return tags;
}
