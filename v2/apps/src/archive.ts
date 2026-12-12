// Archive detection for the Files "Extract Here" context-menu item
// (gap unit 41). Pure so files-units-test.js can drive it: the CLI
// (`sevyn files extract`) decides the real format by magic bytes —
// this only decides whether the menu offers extraction, by name.

const ARCHIVE_SUFFIXES = [".tar.gz", ".tgz", ".tar", ".zip"];

/** True when `name` looks like an extractable archive (.zip, .tar,
 * .tar.gz, .tgz — case-insensitive). A bare ".zip" dotfile has no
 * stem to name the destination folder after, so it does not count. */
export function isArchiveName(name: string): boolean {
  const lower = name.toLowerCase();
  return ARCHIVE_SUFFIXES.some(
    (suffix) => lower.endsWith(suffix) && lower.length > suffix.length,
  );
}
