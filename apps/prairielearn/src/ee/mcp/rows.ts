/**
 * Reads rows as JSON lines until the next one would take them past `maxChars`, counting a newline
 * after each. Stops reading there, so the rest are never fetched.
 */
export async function collectRows(rows: AsyncIterable<Record<string, unknown>>, maxChars: number) {
  const lines: string[] = [];
  let chars = 0;
  for await (const row of rows) {
    const line = JSON.stringify(row);
    if (chars + line.length + 1 > maxChars) return { lines, full: true };
    lines.push(line);
    chars += line.length + 1;
  }
  return { lines, full: false };
}
