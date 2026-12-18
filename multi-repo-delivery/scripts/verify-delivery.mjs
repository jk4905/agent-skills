#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { inspect, git, readInput } from './inspect-repositories.mjs';

const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const pathsValid = values => Array.isArray(values) && values.every(value =>
  typeof value === 'string' && value && !value.includes('\0'));

function contains(root, ancestor, tip) {
  if (!ancestor || !tip) return null;
  if (ancestor === tip) return true;
  const result = git(root, ['merge-base', '--is-ancestor', ancestor, tip]);
  if (result.status === 0) return true;
  if (result.status !== 1) return null;
  const shallow = git(root, ['rev-parse', '--is-shallow-repository']);
  return shallow.status === 0 && shallow.stdout.trim() === 'false' ? false : null;
}

function diffPaths(root, from, to) {
  const result = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--name-only', '-z', from, to, '--']);
  return result.status === 0 ? result.stdout.split('\0').filter(Boolean) : null;
}

function checkDiff(row, repo) {
  const { requiredPaths = [], preservePaths = [] } = repo;
  if (!pathsValid(requiredPaths) || !pathsValid(preservePaths)) {
    row.issues.push('invalid-path-list');
    return;
  }
  row.diffBase = repo.baseSha?.toLowerCase() ?? row.baseSha;
  if (!row.diffBase) {
    if (requiredPaths.length || preservePaths.length) row.issues.push('diff-base-required');
    return;
  }
  const based = contains(row.root, row.diffBase, row.commit);
  if (based !== true) {
    row.issues.push(based === false ? 'base-not-ancestor' : 'base-ancestry-unverified');
    return;
  }
  const files = diffPaths(row.root, row.diffBase, row.commit);
  if (!files) {
    row.issues.push('diff-unverified');
    return;
  }
  row.changedPaths = files;
  const changed = new Set(files);
  row.missingPaths = requiredPaths.filter(path => !changed.has(path));
  row.touchedPreservedPaths = preservePaths.filter(path => changed.has(path));
  if (row.missingPaths.length) row.issues.push('required-path-missing');
  if (row.touchedPreservedPaths.length) row.issues.push('preserved-path-changed');

  // A later commit can revert the work even when the original SHA is reachable.
  if (row.contains && row.targetSha !== row.commit) {
    const later = diffPaths(row.root, row.commit, row.targetSha);
    if (!later) row.issues.push('target-diff-unverified');
    else {
      row.changedAgain = later.filter(path => changed.has(path));
      if (row.changedAgain.length) row.issues.push('review-later-changes');
    }
  }
}

function projectFrom(remoteUrl) {
  const scp = /^([\w.-]+):([^/].*)$/.exec(remoteUrl);
  const url = new URL(scp ? 'ssh://' + scp[1] + '/' + scp[2] : remoteUrl);
  if (!['https:', 'http:', 'ssh:'].includes(url.protocol)) throw new Error();
  const project = decodeURIComponent(url.pathname.slice(1)).replace(/\.git$/, '');
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(project)) throw new Error();
  const host = url.protocol === 'ssh:' ? url.hostname : url.host;
  return { host, project };
}

function checkMergeRequest(row, iid) {
  if (!Number.isSafeInteger(iid) || iid <= 0) {
    row.issues.push('invalid-mr');
    return;
  }
  try {
    const { host, project } = projectFrom(row.remoteUrl);
    const endpoint = 'projects/' + encodeURIComponent(project) + '/merge_requests/' + iid;
    const reply = spawnSync('glab', ['api', '--method', 'GET', '--hostname', host, endpoint], {
      cwd: row.root, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL',
      env: { ...process.env, GLAB_CHECK_UPDATE: 'false', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    if (reply.status !== 0) throw new Error();
    const mr = JSON.parse(reply.stdout);
    if (mr.iid !== iid || !mr.state || !mr.target_branch || !mr.source_branch) throw new Error();
    row.mr = {
      iid, state: mr.state, url: mr.web_url, source: mr.source_branch, target: mr.target_branch,
      head: mr.sha, merge: mr.merge_commit_sha, squash: mr.squash_commit_sha,
      checkedAt: new Date().toISOString()
    };
    if (mr.target_branch !== row.target) row.issues.push('mr-target-mismatch');
    if (row.source && mr.source_branch !== row.source) row.issues.push('mr-source-mismatch');
    if (![mr.sha, mr.merge_commit_sha, mr.squash_commit_sha].includes(row.commit)) {
      row.issues.push('mr-commit-unverified');
    }
    const pipeline = mr.head_pipeline ?? mr.pipeline;
    if (pipeline) {
      row.ci = { id: pipeline.id, status: pipeline.status, sha: pipeline.sha, url: pipeline.web_url };
    }
    if (!pipeline?.sha || pipeline.sha !== row.commit) row.issues.push('ci-commit-unverified');
    else if (pipeline.status !== 'success') row.issues.push('ci-not-passed');
  } catch {
    row.issues.push('mr-unverified');
  }
}

function verify(repo) {
  const row = inspect(repo);
  Object.assign(row, { commit: null, contains: null, changedPaths: null, blockedBy: [], mr: null, ci: null });
  if (!row.root || row.issues.some(issue => issue.startsWith('invalid-'))) return row;
  if (typeof repo.commit !== 'string' || !fullSha.test(repo.commit)) {
    row.issues.push('invalid-commit');
    return row;
  }
  row.commit = repo.commit.toLowerCase();
  if (!row.target) row.issues.push('target-required');
  row.contains = contains(row.root, row.commit, row.targetSha);
  if (row.contains === null) row.issues.push('containment-unverified');
  if (row.contains === false) row.issues.push('commit-not-in-target');
  checkDiff(row, repo);
  if (repo.mr !== undefined) checkMergeRequest(row, repo.mr);
  return row;
}

function checkDependencies(rows, inputs) {
  const byPath = new Map();
  for (const [index, row] of rows.entries()) {
    const upstream = inputs[index]?.dependsOn ?? [];
    if (!pathsValid(upstream)) row.issues.push('invalid-dependencies');
    row.dependsOn = pathsValid(upstream) ? [...new Set(upstream)] : [];
    const duplicate = byPath.get(row.path);
    if (duplicate) {
      duplicate.issues.push('duplicate-path');
      row.issues.push('duplicate-path');
    }
    byPath.set(row.path, row);
  }
  const active = new Set();
  const done = new Set();
  function visit(row) {
    if (!row || done.has(row)) return;
    if (active.has(row)) {
      row.issues.push('dependency-cycle');
      return;
    }
    active.add(row);
    for (const path of row.dependsOn) {
      const parent = byPath.get(path);
      visit(parent);
      if (!parent || parent.issues.length) row.blockedBy.push(path);
    }
    if (row.blockedBy.length) row.issues.push('dependency-blocked');
    active.delete(row);
    done.add(row);
  }
  rows.forEach(visit);
}

if (process.argv.includes('--help')) {
  console.log('node verify-delivery.mjs < deliveries.json\n' +
    'Nonempty array of {path,target,commit} with a full SHA. Optional: remote, source, expectedTarget,\n' +
    'base, baseSha, requiredPaths[], preservePaths[], dependsOn[] (path keys), mr (GitLab IID).\n' +
    'Specify base for a diff. Exit 0 verified, 1 issues, 2 invalid JSON input.');
} else {
  let inputs;
  try {
    inputs = readInput();
  } catch {
    console.error('Expected a nonempty JSON array on stdin. See --help.');
    process.exitCode = 2;
  }
  if (inputs) {
    const rows = inputs.map(verify);
    checkDependencies(rows, inputs);
    console.log(JSON.stringify(rows, null, 2));
    if (rows.some(row => row.issues.length)) process.exitCode = 1;
  }
}
