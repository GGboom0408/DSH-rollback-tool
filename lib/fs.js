/**
 * fs.js — the filesystem this plugin must use.
 *
 * Host plugin code runs inside the Electron main process, where `node:fs` is
 * patched so that any path ending in `.asar` resolves to a *virtual directory*.
 * For this plugin that patch is actively wrong on two counts:
 *
 *   1. `statSync(install/resources/app.asar).isFile()` returns false, so every
 *      "is this a real DSH install" check failed inside the app even though the
 *      same code passed when run under plain Node.
 *   2. `cpSync`/`readdirSync` over an install tree would descend into that
 *      virtual directory and copy its entries instead of the archive bytes,
 *      which would silently corrupt every snapshot.
 *
 * Electron exposes `original-fs` for exactly this: the same API surface without
 * the asar patch. Under plain Node (`node --check`, the contract tests) that
 * module does not exist, so fall back to `node:fs` — there the patch does not
 * exist either and the two are equivalent.
 */
import nodeFs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let fs = nodeFs;
try {
  // Only present inside the Electron runtime; CJS export, so require is enough.
  fs = require('original-fs');
} catch {
  /* plain Node: node:fs is already unpatched */
}

export default fs;

/** True when this process resolves `.asar` paths as real files. */
export const usingOriginalFs = fs !== nodeFs;
