// Prints the CHANGELOG.md section for a version, for the GitHub release body.
// Usage: node scripts/release-notes.js 0.1.0   Exits 1 if the version has no entry.
import { readFileSync } from 'node:fs';

const version = process.argv[2];
if (!version) { console.error('Usage: node scripts/release-notes.js <version>'); process.exit(1); }
const sections = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split(/^## \[/m);
const section = sections.find((s) => s.startsWith(`${version}]`));
if (!section) { console.error(`No CHANGELOG.md entry for ${version}.`); process.exit(1); }
process.stdout.write(`${section.split('\n').slice(1).join('\n').trim()}\n`);
