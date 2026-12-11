import { test } from "node:test";
import assert from "node:assert/strict";
import { isTechnicalCorrection } from "../server/core/soul";
import {
  CODING_RULES,
  EMPLOYEE_DECISION_RULES,
  EMPLOYEE_TASK_RULES,
  FROZEN_SYSTEM_VERSION,
} from "../server/core/prompt";

test("isTechnicalCorrection matches existing RE_CORRECTION and explicit technical corrections", () => {
  const alwaysCorrections = [
    "你搞错了",
    "理解错了，重做吧",
    "不对啊，这不是我要的结果",
    "That is wrong",
    "This output is incorrect",
    "改错了，把逻辑恢复一下",
    "分支建错了",
    "基线错了",
    "不是这样合入的",
    "别这么做",
    "不要这么做",
    "下次别直接推上去",
    "以后不要把测试分支合回来",
    "记住不要强推",
    "别再强推了",
    "wrong branch used here",
  ];
  for (const text of alwaysCorrections) {
    assert.equal(isTechnicalCorrection(text, true), true, `expected true (recent=true) for: ${text}`);
    assert.equal(isTechnicalCorrection(text, false), true, `expected true (recent=false) for: ${text}`);
  }
});

test("isTechnicalCorrection matches polite/technical owner corrections when referencing a recent delivery", () => {
  const deliveryCorrections = [
    "这个应该基于主干发版分支切出",
    "不应该基于多人共享的集成测试分支",
    "不要强推",
    "别改基线",
    "不要把集成测试分支合入功能分支",
    "这里基线不对，应该保留原基线",
    "合并方向反了",
    "应该用 cherry-pick 推到集成环境，不要重置原分支",
    "分支应该基于 release，不应该基于 test。你能重新处理一下吗？",
    "Don't force push to this branch.",
    "This should be based on the release baseline, not the shared integration branch.",
  ];
  for (const text of deliveryCorrections) {
    assert.equal(isTechnicalCorrection(text, true), true, `expected true (recent=true) for: ${text}`);
  }

  // Contextual delivery-relative wording should not false-positive when there is no recent task delivery
  const contextualOnly = [
    "帮我开发一个导出功能，应该基于主干发版分支",
    "新需求：不要强推，直接切分支开发",
    "This should be based on the main branch",
  ];
  for (const text of contextualOnly) {
    assert.equal(isTechnicalCorrection(text, false), false, `expected false (recent=false) for: ${text}`);
  }
});

test("isTechnicalCorrection avoids false positives on casual questions, acknowledgments, and ordinary requests", () => {
  const nonCorrections = [
    "",
    "   ",
    "收到，谢谢",
    "好的，辛苦了",
    "没问题，先这样吧",
    "不错，干得好",
    "对了，谢谢你",
    "OK",
    "应该基于哪个分支？",
    "请问应该基于主干还是发版分支？",
    "是不是应该基于主干切分支？",
    "可以强推吗？",
    "为什么这个接口返回 500？",
    "线上报错了，帮我查下日志",
    "帮我基于主干新建一个分支做导出功能",
    "新任务：帮我优化首页加载性能，不要改现有接口签名",
    "What branch should this be based on?",
    "Can we merge this now?",
  ];
  for (const text of nonCorrections) {
    assert.equal(isTechnicalCorrection(text, true), false, `expected false (recent=true) for: ${text}`);
    assert.equal(isTechnicalCorrection(text, false), false, `expected false (recent=false) for: ${text}`);
  }
});

test("prompt.ts promotes invariant Git safety & cross-baseline rules into frozen system and bumps FROZEN_SYSTEM_VERSION to 3", () => {
  assert.ok(FROZEN_SYSTEM_VERSION >= 3);
  assert.match(CODING_RULES, /--force-with-lease/);
  assert.match(CODING_RULES, /checkout -B\/switch -C\/branch -f\/reset --hard/);
  assert.match(CODING_RULES, /detached HEAD 或临时集成 worktree/);
  assert.match(CODING_RULES, /cherry-pick/);
  assert.match(CODING_RULES, /严禁将多人共享的集成联调\/测试分支反向合入功能分支/);
  assert.match(CODING_RULES, /常规开发\/提交\/合并\/推送授权绝不隐含或覆盖上述高危操作/);
  assert.match(EMPLOYEE_DECISION_RULES, /绝不涵盖强推、改写\/重置已有分支历史或基线、删分支及生产发布/);
  assert.match(EMPLOYEE_TASK_RULES, /常规开发\/提交\/合并\/推送授权绝不涵盖强推、分支历史\/基线改写或删分支/);
});
