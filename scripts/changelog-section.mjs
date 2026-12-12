/** Print the changelog body for a release tag and reject missing or empty notes. */
import { readFile } from 'node:fs/promises';

const version = (process.argv[2] ?? '').replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
	console.error('Usage: node scripts/changelog-section.mjs <version>');
	process.exit(2);
}

const markdown = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
/* Sections are `## [0.4.0] - 07/26/2026` and run until the next `## `. */
const sections = markdown.split(/^## +/m).slice(1);
const escaped = version.replace(/\./g, '\\.');
const section = sections.find((entry) =>
	new RegExp(`^\\[?${escaped}\\]?(?:\\s|$)`).test(entry.trimStart())
);

if (!section) {
	console.error(`CHANGELOG.md has no section for ${version}.`);
	process.exit(1);
}

const body = section.split('\n').slice(1).join('\n').trim();
if (!body) {
    console.error(`CHANGELOG.md has empty notes for ${version}.`);
    process.exit(1);
}
console.log(body);
