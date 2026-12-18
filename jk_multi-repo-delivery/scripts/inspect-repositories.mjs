#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: 'file:ssh:git:https:http',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o UpdateHostKeys=no -o StrictHostKeyChecking=yes',
  GIT_ASKPASS: 'false',
  GOTOOLCHAIN: 'local',
  COREPACK_ENABLE_AUTO_PIN: '0',
  COREPACK_ENABLE_NETWORK: '0',
  npm_config_update_notifier: 'false',
  npm_config_logs_max: '0'
};
// A caller running inside a hook may have exported its own repository paths.
for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) {
  delete env[name];
}

function run(root, command, args) {
  const result = spawnSync(command, args, {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024
  });
  if (result.error || result.status === null) return { status: -1, stdout: '' };
  return { status: result.status, stdout: result.stdout };
}

export function git(root, args) {
  return run(root, 'git', ['-c', 'core.fsmonitor=false', ...args]);
}

export function readInput() {
  const rows = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Expected a nonempty array');
  return rows;
}

function oneLine(result) {
  return result.status === 0 ? result.stdout.replace(/\n$/, '') || null : null;
}

function readToolchain(root) {
  const required = {};
  const actual = { git: oneLine(git(root, ['--version'])), node: process.version };
  for (const file of ['.nvmrc', '.node-version']) {
    if (existsSync(join(root, file))) required[file] = readFileSync(join(root, file), 'utf8').trim();
  }
  if (existsSync(join(root, 'package.json'))) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    required.engines = pkg.engines ?? {};
    required.packageManager = pkg.packageManager ?? null;
    const manager = /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1] ?? 'npm';
    actual[manager] = oneLine(run(root, manager, ['--version']));
  }
  for (const file of ['go.mod', 'go.work']) {
    if (!existsSync(join(root, file))) continue;
    const content = readFileSync(join(root, file), 'utf8');
    required[file] = content.match(/^(go|toolchain)\s+\S+/gm) ?? [];
    actual.go = oneLine(run(root, 'go', ['version']));
  }
  return { required, actual };
}

function inspectLocal(row) {
  const { root, issues } = row;
  row.branch = oneLine(git(root, ['branch', '--show-current']));
  row.head = oneLine(git(root, ['rev-parse', '--verify', 'HEAD^{commit}']));
  if (!row.branch) issues.push('detached-head');
  if (!row.head) issues.push('head-unverified');
  if (row.source && row.source !== row.branch) issues.push('source-mismatch');

  const status = git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '-uall', '--ignore-submodules=none']);
  if (status.status !== 0) {
    issues.push('status-unverified');
  } else {
    row.changes = status.stdout.split('\0').filter(Boolean).map(entry => ({
      status: entry.slice(0, 2), path: entry.slice(3)
    }));
    row.dirty = row.changes.length > 0;
    if (row.dirty) issues.push('dirty-worktree');
  }

  const trees = git(root, ['worktree', 'list', '--porcelain', '-z']);
  if (trees.status !== 0) issues.push('worktrees-unverified');
  row.worktrees = trees.stdout.split('\0\0').filter(Boolean).map(record => {
    const lines = record.split('\0');
    return {
      path: lines[0].slice('worktree '.length),
      branch: lines.find(line => line.startsWith('branch '))?.slice('branch refs/heads/'.length) ?? null,
      head: lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? null,
      locked: lines.some(line => /^locked( |$)/.test(line)),
      prunable: lines.some(line => /^prunable( |$)/.test(line))
    };
  });
  const gitDir = oneLine(git(root, ['rev-parse', '--absolute-git-dir']));
  if (!gitDir) issues.push('operations-unverified');
  else {
    row.operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply',
      'rebase-merge', 'sequencer', 'BISECT_LOG', 'index.lock'].filter(name => existsSync(join(gitDir, name)));
    if (row.operations.length) issues.push('operation-in-progress');
  }

  const directory = oneLine(git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']));
  if (!directory) issues.push('hooks-unverified');
  else {
    try {
      const names = existsSync(directory) ? readdirSync(directory) : [];
      const executable = names.filter(name => {
        if (name.endsWith('.sample')) return false;
        try { accessSync(join(directory, name), constants.X_OK); return true; }
        catch { return false; }
      });
      row.hooks = { directory, executable };
    } catch { issues.push('hooks-unverified'); }
  }
  try {
    row.toolchain = readToolchain(root);
    if (Object.values(row.toolchain.actual).includes(null)) issues.push('tool-unavailable');
  } catch { issues.push('toolchain-unverified'); }
}

function publicUrl(url) {
  return url.replace(/[?#].*$/, '').replace(/^([a-z][\w+.-]*:\/\/)?[^/]*@/i, '$1');
}

function inspectRemote(row, expectedBaseSha) {
  const { root, remote, issues } = row;
  const url = oneLine(git(root, ['remote', 'get-url', remote]));
  const push = oneLine(git(root, ['remote', 'get-url', '--push', '--all', remote]));
  if (!url || !push) {
    issues.push('remote-unverified');
    return;
  }
  row.remoteUrl = publicUrl(url);
  row.pushUrls = push.split('\n').map(publicUrl);
  if (push !== url) issues.push('push-remote-differs');

  const requested = { base: row.base, source: row.source ?? row.branch, target: row.target };
  const refs = [...new Set(Object.values(requested).filter(Boolean).map(name => 'refs/heads/' + name))];
  if (!refs.length) return;
  const listing = git(root, ['ls-remote', '--heads', '--', remote, ...refs]);
  if (listing.status !== 0) issues.push('remote-unreachable');
  const heads = new Map();
  if (listing.status === 0) {
    row.remoteCheckedAt = new Date().toISOString();
    for (const line of listing.stdout.split('\n')) {
      const [sha, ref] = line.split('\t');
      if (ref) heads.set(ref, sha);
    }
  }
  for (const [key, name] of Object.entries(requested)) {
    if (!name) continue;
    const sha = heads.get('refs/heads/' + name) ?? null;
    row[key + 'Sha'] = sha;
    // A local source branch can legitimately precede its first push.
    if (!sha && key !== 'source') issues.push(key + '-unverified');
  }
  if (expectedBaseSha && row.baseSha && row.baseSha !== expectedBaseSha.toLowerCase()) issues.push('base-drift');
  const start = expectedBaseSha?.toLowerCase() ?? row.baseSha;
  if (start && row.head) {
    const ancestry = git(root, ['merge-base', '--is-ancestor', start, row.head]);
    if (ancestry.status === 0) row.baseInHead = true;
    else if (ancestry.status === 1 &&
      oneLine(git(root, ['rev-parse', '--is-shallow-repository'])) === 'false') {
      row.baseInHead = false;
      issues.push('base-not-in-head');
    } else issues.push('base-ancestry-unverified');
  }
}

export function inspect(repo) {
  const row = {
    path: typeof repo?.path === 'string' ? repo.path : null,
    root: null, remote: null, remoteUrl: null, pushUrls: [], remoteCheckedAt: null,
    branch: null, head: null, base: null, baseSha: null, baseInHead: null, source: null, sourceSha: null,
    target: null, targetSha: null, dirty: null, changes: [], worktrees: [], operations: [],
    hooks: null, toolchain: null, issues: []
  };
  if (!row.path || row.path.includes('\0')) {
    row.issues.push('invalid-path');
    return row;
  }
  row.root = oneLine(git(row.path, ['rev-parse', '--show-toplevel']));
  if (!row.root) {
    row.issues.push('not-a-repository');
    return row;
  }
  const remote = repo.remote ?? 'origin';
  if (typeof remote !== 'string' || !/^[a-z0-9_][a-z0-9_.-]*$/i.test(remote)) {
    row.issues.push('invalid-remote');
  } else row.remote = remote;
  for (const key of ['base', 'source', 'target', 'expectedTarget']) {
    const branch = repo[key];
    if (branch === undefined) continue;
    if (typeof branch !== 'string' || /^(-|refs\/)|\0/.test(branch)
      || git(row.root, ['check-ref-format', 'refs/heads/' + branch]).status !== 0) {
      row.issues.push('invalid-' + key);
    } else row[key] = branch;
  }
  if (repo.baseSha !== undefined && (!row.base || typeof repo.baseSha !== 'string'
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(repo.baseSha))) row.issues.push('invalid-baseSha');
  if (row.issues.length) return row;
  if (row.expectedTarget && row.expectedTarget !== row.target) row.issues.push('target-mismatch');
  inspectLocal(row);
  inspectRemote(row, repo.baseSha);
  return row;
}

if (existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.includes('--help')) {
    console.log('node inspect-repositories.mjs < repos.json\n' +
      '[{"path":".","remote":"origin","base":"main","source":"feature/x","target":"test","expectedTarget":"test"}]\n' +
      'Only path is required. Use short branch names. baseSha optionally pins base to a full commit ID.\n' +
      'Exit 0 clean, 1 issues in one or more rows, 2 invalid input.');
  } else {
    try {
      const rows = readInput().map(inspect);
      console.log(JSON.stringify(rows, null, 2));
      if (rows.some(row => row.issues.length)) process.exitCode = 1;
    } catch {
      console.error('Expected a nonempty JSON array on stdin. See --help.');
      process.exitCode = 2;
    }
  }
}
