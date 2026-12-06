#!/usr/bin/env node
/**
 * Keeps the agent surfaces equal to `.context/docs/README.md`, and the context
 * base free of template gaps.
 *
 * `--write` (npm run export:context) copies the source over every surface.
 * Without it (npm run check:context), the surfaces are compared and the first
 * difference is reported, and every Markdown file under `.context/` is searched
 * for a `{{PLACEHOLDER}}` or `<!-- fill: -->` the template left; exit code 1
 * means a surface drifted or a gap is left, never that the content is wrong.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareSurface, findPlaceholders, SOURCE, SURFACES } from './context-surfaces.mjs';

const CONTEXT_DIR = '.context';

const PREVIEW_LENGTH = 96;

/** Reads a file relative to `root`; '' when it does not exist. */
function read(root, path) {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return '';
    }

    throw error;
  }
}

/** Every Markdown file under `.context/`, relative to `root`; none when the folder does not exist. */
function contextFiles(root) {
  try {
    return readdirSync(join(root, CONTEXT_DIR), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => relative(root, join(entry.parentPath, entry.name)))
      .sort();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

/**
 * Writes or checks the surfaces under `root`.
 *
 * @param {{root: string, write: boolean}} options - Repository root, and whether to write instead of check.
 * @returns {{ok: boolean, messages: string[]}} The outcome and what to print.
 */
export function run({ root, write }) {
  const source = read(root, SOURCE);

  if (source === '') {
    return { ok: false, messages: [`${SOURCE} is missing: it is the source every surface copies.`] };
  }

  if (write) {
    for (const surface of SURFACES) {
      // The directory may be gone: deleting it is how someone recovers from a surface broken by hand.
      mkdirSync(dirname(join(root, surface)), { recursive: true });
      writeFileSync(join(root, surface), source);
    }

    return { ok: true, messages: [`Wrote ${SURFACES.join(', ')} from ${SOURCE}.`] };
  }

  const problems = [];

  for (const surface of SURFACES) {
    const diff = compareSurface(source, read(root, surface));

    if (!diff.equal) {
      problems.push(
        `${surface} is not a copy of ${SOURCE}, line ${diff.line}:\n`
          + `      source:  ${diff.source.trim().slice(0, PREVIEW_LENGTH)}\n`
          + `      surface: ${diff.surface.trim().slice(0, PREVIEW_LENGTH)}`,
      );
    }
  }

  const gaps = contextFiles(root).flatMap((path) => findPlaceholders(read(root, path))
    .map((gap) => `${path}:${gap.line}: ${gap.text.trim().slice(0, PREVIEW_LENGTH)}`));

  if (problems.length > 0 || gaps.length > 0) {
    const messages = [];

    if (problems.length > 0) {
      messages.push(
        'The agent surfaces drifted from their source:',
        ...problems.map((problem) => `  - ${problem}`),
        'Run `npm run export:context` and commit the result.',
      );
    }

    if (gaps.length > 0) {
      messages.push(
        'The context base still has template gaps to fill:',
        ...gaps.map((gap) => `  - ${gap}`),
      );
    }

    return { ok: false, messages };
  }

  return {
    ok: true,
    messages: [`OK: ${SURFACES.join(', ')} are copies of ${SOURCE}, and ${CONTEXT_DIR}/ has no template gaps.`],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const result = run({ root: process.cwd(), write: process.argv.includes('--write') });
  const stream = result.ok ? process.stdout : process.stderr;

  stream.write(`${result.messages.join('\n')}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
