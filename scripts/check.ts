import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const files: string[] = [];
async function walk(directory: string): Promise<void> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const location = path.join(directory, entry.name);
    if (entry.isDirectory() && !['node_modules', '.git', '.ssai'].includes(entry.name)) await walk(location);
    else if (entry.isFile() && /\.(ts|js)$/.test(entry.name)) files.push(location);
  }
}
for (const directory of ['src', 'bin', 'tests', 'scripts', 'public/admin']) {
  try { await walk(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
let failures = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--check', file], { encoding: 'utf8' });
  if (result.status !== 0) { failures++; console.error(`${file}\n${result.stderr || result.error?.message}`); }
}
console.log(`Node TypeScript/JavaScript 语法检查：${files.length} 个文件，${failures} 个失败。此检查不执行 TypeScript 静态类型检查。`);
process.exitCode = failures ? 1 : 0;
