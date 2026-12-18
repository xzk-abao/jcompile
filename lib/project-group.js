#!/usr/bin/env node
'use strict';

/**
 * L4 报告按项目归组：新旧 usage 事件统一用规范化项目根路径作 key，
 * 避免同项目因有无 project_key 拆成两行，也避免无项目根的 cwd 被当成独立项目。
 */

const { canonicalProjectPath, findProjectRoot } = require('./task-context');

const UNASSIGNED_PROJECT = '（未归属项目）';
const UNKNOWN_PROJECT = '（未知项目）';

function groupOfEvent(ev) {
  const projectKey = String((ev && ev.project_key) || '').trim();
  const project = String((ev && ev.project) || '').trim();
  const cwd = String((ev && ev.cwd) || '').trim();

  if (project) {
    const canonical = canonicalProjectPath(project);
    const key = canonical ? `path:${canonical}` : (projectKey ? `key:${projectKey}` : `raw:${project}`);
    return { key, project, project_key: projectKey };
  }

  if (cwd) {
    const root = findProjectRoot(cwd);
    if (root) {
      const canonical = canonicalProjectPath(root);
      return {
        key: canonical ? `path:${canonical}` : `key:${projectKey || root}`,
        project: root,
        project_key: projectKey,
      };
    }
    return { key: 'unassigned', project: UNASSIGNED_PROJECT, project_key: '' };
  }

  if (projectKey) return { key: `key:${projectKey}`, project: projectKey, project_key: projectKey };
  return { key: 'unknown', project: UNKNOWN_PROJECT, project_key: '' };
}

module.exports = { groupOfEvent, UNASSIGNED_PROJECT, UNKNOWN_PROJECT };
