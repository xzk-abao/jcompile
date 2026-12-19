'use strict';

/**
 * 制度台账 schema 唯一来源：校验枚举与 registry.note 说明都从这里生成，
 * 新增枚举值时只改这一处，doctor 会提示旧 note 过期。
 */

const SCHEMA_ENUMS = {
  scope: ['global', 'project', 'machine'],
  class: ['mechanical', 'truth', 'semantic', 'governance'],
  carrier: ['rule', 'hook', 'hook+skill', 'skill', 'hook+rule'],
  severity: ['critical', 'high', 'medium', 'low'],
  status: ['draft', 'active', 'challenged', 'dormant', 'retired'],
  agents: ['claude', 'codex', 'dsh'],
  events: [
    'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit',
    'Stop', 'StopFailure', 'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
    'Notification', 'PreCompact', 'PostCompact', 'PermissionRequest', 'TeammateIdle',
    'Elicitation', 'ElicitationResult', 'PostToolBatch',
  ],
};

// 合并组：只合并维护入口与上下文展示，成员保留原 ID 供 fixtures/事故追溯
const GROUPS = {
  'user-intent': { title: '用户意图与决策真实性', ids: ['INS-0011', 'INS-0012'] },
  'hook-dev': { title: 'Hook 开发规范与测试模板', ids: ['INS-0038', 'INS-0039'] },
  'engine-contract': { title: '引擎开发契约与自动测试', ids: ['INS-0040', 'INS-0047'] },
};

function schemaNote(enums = SCHEMA_ENUMS, groups = GROUPS) {
  const e = enums;
  return '制度台账：每条制度一个 id。字段说明由 compiler/registry-schema.js 生成：' +
    `scope 取值 ${e.scope.join('|')}；class 取值 ${e.class.join('|')}；` +
    `carrier 取值 ${e.carrier.join('|')}（hook 类必须带 fixtures，至少 1 正例 + 1 反例，否则 doctor 报错）；` +
    `severity 取值 ${e.severity.join('|')}；status 取值 ${e.status.join('|')}；` +
    `agents 取值 ${e.agents.join('|')}，doctor 按此核对对应 hooks 配置；` +
    `group 可选，取值 ${Object.keys(groups).join('|')}（合并组只合并维护入口与展示，成员保留原 ID）。`;
}

const SCHEMA_NOTE = schemaNote();

function checkRegistryNote(reg) {
  return reg && reg.note === SCHEMA_NOTE ? null : 'registry.note 与当前 schema 说明不一致，运行 node compiler/jcompile.js schema --write 刷新';
}

function checkGroups(reg) {
  const errors = [];
  const byId = new Map((reg.institutions || []).map((i) => [i.id, i]));
  for (const inst of reg.institutions || []) {
    if (inst.group !== undefined && !Object.prototype.hasOwnProperty.call(GROUPS, inst.group)) {
      errors.push(`${inst.id}: group=${inst.group} 不在合并组枚举 ${Object.keys(GROUPS).join('/')}`);
      continue;
    }
    if (inst.group) {
      const ids = GROUPS[inst.group].ids;
      if (!ids.includes(inst.id)) errors.push(`${inst.id}: 不属于合并组 ${inst.group}（成员应为其一：${ids.join(',')}）`);
    }
  }
  for (const [name, g] of Object.entries(GROUPS)) {
    for (const id of g.ids) {
      const inst = byId.get(id);
      if (!inst) errors.push(`合并组 ${name}: 成员 ${id} 不在台账中`);
      else if (inst.group !== name) errors.push(`${id}: 应标 group=${name}`);
    }
  }
  return errors;
}

module.exports = { SCHEMA_ENUMS, SCHEMA_NOTE, GROUPS, schemaNote, checkRegistryNote, checkGroups };