'use strict';

// 提醒与回执核验必须用同一口径：候选标签「可进制度」是讨论，不是指令。
const HARD_TRIGGER = /((?<![改促推可])进制度|(?<![登标惦])记一下|(?<![登标惦])记一笔|(?<![进可])入制度|把它记下来)/;
const SOFT_TRIGGER = /(这个错|又犯|说错了|又错了)/;

module.exports = { HARD_TRIGGER, SOFT_TRIGGER };