// 用 GitHub API 建一个 Release。凭据从 git credential fill 取，不落盘、不回显。
// 用法：node scripts/make-release.mjs v0.9.7 <notes 文件路径>
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [tag, notesFile] = process.argv.slice(2);
if (!tag || !notesFile) {
  console.error('用法：node scripts/make-release.mjs <tag> <notes.md>');
  process.exit(2);
}

const REPO = 'wuuuuu123-32/dsh-tandem';

function token() {
  const out = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
  });
  const line = out.split('\n').find(l => l.startsWith('password='));
  if (!line) throw new Error('git credential fill 没给出 password');
  return line.slice('password='.length).trim();
}

const body = JSON.stringify({
  tag_name: tag,
  name: `${tag} — 任务级轮次预算也退还「没跑起来」的额度`,
  body: readFileSync(notesFile, 'utf8'),
});

const res = await fetch(`https://api.github.com/repos/${REPO}/releases`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token()}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  },
  body,
});

const json = await res.json();
if (json.html_url) {
  console.log('OK ' + json.html_url);
} else {
  console.error('FAIL ' + res.status + ' ' + JSON.stringify(json).slice(0, 500));
  process.exit(1);
}
