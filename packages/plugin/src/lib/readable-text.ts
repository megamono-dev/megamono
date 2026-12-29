import { isUtf8 } from 'node:buffer';

/** What finds text that Megamono can read and write back without losing any. */
export interface ReadableFiles {
  /** The bytes of a file, or null when there's none. */
  bytes(path: string): Buffer | null;
}

/** Decoding anything but UTF-8 and writing it again would damage the file. */
export function isReadable(files: ReadableFiles, path: string): boolean {
  const bytes = files.bytes(path);
  return bytes === null || isUtf8(bytes);
}

/** End it with the step that comes next, as with `outsideLinkProblem`. */
export function encodingProblem(path: string): string {
  return `${path} isn't UTF-8, so Megamono leaves it alone. Convert it to UTF-8`;
}
