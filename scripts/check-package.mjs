import {execFileSync} from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, access, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const forbiddenPath=path=>/(^|\/)(?:node_modules|\.local|dist|data|work|test-results|playwright-report|AGENTS\.md|CLAUDE\.md|AI_README\.md|PLAN\.md)(\/|$)|\.log$|\.tgz$|\.env(?:\.|$)/.test(path);
const publicPath=path=>/^(?:\.gitignore|\.github\/workflows\/[^/]+\.ya?ml|LICENSE(?:\.[\w-]+)?|THIRD_PARTY_NOTICES\.md|CHANGELOG\.md|README(?:\.(?:zh|en)|_EN)?\.md|package(?:-lock)?\.json|cordis\.patch\.yml|(?:src|lib|scripts|test)\/.+\.(?:mjs|js|jsx|cjs|json)|docs\/(?:[^/]+\.(?:md|json)|images\/[^/]+\.(?:png|jpe?g|webp|svg)))$/.test(path);
const check=(paths,label)=>{const bad=paths.filter(path=>forbiddenPath(path)||!publicPath(path));if(bad.length)throw Error(label+': '+bad.join(', '));};
const checkContent=(path,data,history=false)=>{
  if(!history && !/\.(?:mjs|js|jsx|cjs|json|md|yml|yaml)$/.test(path))return;
  if(/\/Users\/[^/]+\/|\/home\/[^/]+\/|gh[pousr]_[A-Za-z0-9]{30,}|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/.test(data))
    throw Error('Private content in '+path);
};
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const commits = [], objects = new Map();
const checkPath = (path, label) => check([path], label);
const checkBytes = (bytes, label) => {
  if (!bytes.includes(0) || /\.(?:mjs|js|jsx|cjs|json|md|yml|yaml)$/.test(label))
    checkContent(label, bytes.toString('utf8'), true);
};
if (existsSync(join(root, '.git'))) {
  const paths = git(['ls-files','--cached','--others','--exclude-standard','-z']).split('\0').filter(Boolean);
  check(paths, 'Private files in Git');
  for (const path of paths) {
    const file = join(root, path);
    if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw Error('Non-owned file: ' + path);
    checkContent(path, await readFile(file, 'utf8'));
  }
  commits.push(...git(['rev-list', '--all']).trim().split('\n').filter(Boolean));
}
// Shared by scripts/sync-docs-kit.mjs in oh-my-dsh.
function auditHistory(root, commits, objects, checkPath, checkBytes) {
  const max = 128 * 1024 * 1024;
  const git = (args, lines = [], encoding = 'utf8') => execFileSync('git', args, {
    cwd: root, input: lines.length ? lines.join('\n') + '\n' : '', encoding, maxBuffer: max + 1024,
  });
  // For a complete ancestry every path and mode was introduced by a root
  // or a change against a parent. Check names BEFORE deduplicating blobs.
  // Include all parents of merges and additions under new names.
  const changes = git(['diff-tree', '--stdin', '--root', '-m', '-r', '--no-renames', '--no-abbrev',
    '--no-ext-diff', '--raw', '--diff-filter=AMT', '-z'], commits).split('\0');
  if (changes.pop() !== '') throw Error('Incomplete Git history');
  const payloads = new Map(commits.map(id => [id, ['commit', 'Commit ' + id]]));
  let revision;
  for (let i = 0; i < changes.length; i++) {
    if (payloads.has(changes[i])) { revision = changes[i]; continue; }
    const entry = /^:\d+ (\d+) [a-f0-9]+ ([a-f0-9]+) [AMT]$/.exec(changes[i]);
    const path = changes[++i];
    if (!revision || !entry || !path) throw Error('Malformed Git change in ' + revision);
    checkPath(path, 'History ' + revision);
    if (entry[1] !== '100644' && entry[1] !== '100755') throw Error('History ' + revision + ': non-file public entry ' + path);
    objects.set(entry[2], path);
  }
  for (const [oid, path] of objects) payloads.set(oid, ['blob', 'Historical file ' + path]);
  const tags = git(['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)', 'refs/tags']).trim().split('\n').filter(Boolean);
  for (const line of tags) {
    const [id, type, ref] = line.split(' ');
    if (type === 'commit') continue;
    if (type !== 'tag') throw Error('Only commit tags may be published: ' + ref);
    payloads.set(id, ['tag', 'Tag ' + ref]);
  }
  const ids = [...payloads.keys()];
  const peeled = tags.filter(line => line.includes(' tag ')).map(line => line.split(' ')[0] + '^{}');
  const info = git(['cat-file', '--batch-check'], [...ids, ...peeled]).trimEnd().split('\n');
  for (const line of info.slice(ids.length)) if (!/^[a-f0-9]+ commit \d+$/.test(line)) throw Error('Only commit tags may be published');
  if (info.length !== ids.length + peeled.length && ids.length + peeled.length) throw Error('Incomplete Git inventory');
  // Bound the buffer by decoded size, not by the number of objects. Verify
  // the framing as binary data so embedded NULs and newlines remain intact.
  for (let i = 0; i < ids.length;) {
    const begin = i;
    let total = 0;
    while (i < ids.length) {
      const [id, type, size] = info[i].split(' ');
      if (id !== ids[i] || type !== payloads.get(id)[0] || !/^\d+$/.test(size) || Number(size) > max) throw Error('Invalid Git object ' + ids[i]);
      const length = info[i].length + 2 + Number(size);
      if (total && total + length > 32 * 1024 * 1024) break;
      total += length;
      i++;
    }
    const data = git(['cat-file', '--batch'], ids.slice(begin, i), null);
    if (data.length !== total) throw Error('Incomplete Git batch');
    let offset = 0;
    for (let j = begin; j < i; j++) {
      const start = offset + info[j].length + 1, end = start + Number(info[j].split(' ')[2]);
      if (data.toString('ascii', offset, start) !== info[j] + '\n' || data[end] !== 10) throw Error('Invalid Git batch framing');
      checkBytes(data.subarray(start, end), payloads.get(ids[j])[1]);
      offset = end + 1;
    }
  }
}
if (commits.length) auditHistory(root, commits, objects, checkPath, checkBytes);
for(const file of ['lib/client.js','lib/format.mjs','src/index.mjs','LICENSE','LICENSE.DSH','THIRD_PARTY_NOTICES.md','README.md'])await access(join(root,file));
const report=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--dry-run','--json'],{cwd:root,encoding:'utf8' }));
const reports = typeof report?.filename === 'string' ? [report] : Object.values(report ?? {});
if (reports.length !== 1 || !Array.isArray(reports[0]?.files)) throw Error('Expected exactly one npm archive');
const [packed] = reports;
check(packed.files.map(f=>f.path),'Internal files in package');
for(const {path}of packed.files)checkContent(path,await readFile(join(root,path),'utf8'));
for(const file of ['lib/client.js','lib/format.mjs'])if(/\/Users\/|\/home\/[^/]+\/|\.local\/(?:review|rewind|research)/.test(await readFile(join(root,file),'utf8')))throw Error('Local build paths leaked into '+file);
console.log(`Installable package checked: ${packed.files.length} files`);
