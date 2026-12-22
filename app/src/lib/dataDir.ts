import path from "path";

/** Folder for the database, backups and templates. Tests point it at a temp folder. */
export function dataDir() {
  return process.env.NODES_DATA_DIR?.trim() || path.join(process.cwd(), "data");
}

/**
 * Path of `<id>.json` inside `dir`, or null when the id could not be one of
 * ours. Ids come from URLs, where an encoded "../" would otherwise reach files
 * outside the folder.
 */
export function jsonFilePath(dir: string, id: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  const root = path.resolve(dir);
  const file = path.resolve(root, `${id}.json`);
  return path.dirname(file) === root ? file : null;
}
