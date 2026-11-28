import { describe, expect, it } from 'vitest';
import { projectReducer, type ReducerResult } from './reducer';
import { createProject } from '../db/project';
import { validatePlan } from '../domain/validate';
import {
  computeSeparations,
  countInked,
  rasterizeSeparations,
  spotPlateStatus,
} from '../domain/spot';

function freshState(): ReducerResult {
  return projectReducer(
    { doc: createProject('测试订单'), confirmError: null, spotError: null, spotHistory: {} },
    { type: 'load', doc: createProject('测试订单') },
  );
}

function stateWithProof(): { state: ReducerResult; pageId: string } {
  const state = freshState();
  const pageId = state.doc.pageOrder[0];
  return { state: projectReducer(state, { type: 'spotEnsure', pageId }), pageId };
}

function inkCounts(state: ReducerResult, pageId: string) {
  const proof = state.doc.spotProofs[pageId];
  const sep = computeSeparations(proof.gridW, proof.gridH, proof.primitives);
  return countInked(rasterizeSeparations(sep));
}

describe('状态机：编辑、拖动与定稿失效', () => {
  it('初始 18 页示例计划可通过校验', () => {
    const state = freshState();
    expect(state.doc.pageOrder).toHaveLength(18);
    expect(state.doc.plan).not.toBeNull();
    expect(validatePlan(state.doc.plan!).ok).toBe(true);
    expect(state.doc.proofStatus).toBe('draft');
  });

  it('连续拖同页（from === to）是空操作，计划与版本不变', () => {
    const state = freshState();
    const before = state.doc.contentVersion;
    const orderBefore = [...state.doc.pageOrder];
    const next = projectReducer(state, { type: 'movePage', fromIndex: 3, toIndex: 3 });
    expect(next).toBe(state);
    expect(next.doc.pageOrder).toEqual(orderBefore);
    expect(next.doc.contentVersion).toBe(before);
  });

  it('拖动到不同位置会重排顺序并重新生成计划', () => {
    const state = freshState();
    const firstId = state.doc.pageOrder[0];
    const secondId = state.doc.pageOrder[1];
    const next = projectReducer(state, { type: 'movePage', fromIndex: 0, toIndex: 2 });
    expect(next.doc.pageOrder[2]).toBe(firstId);
    expect(next.doc.contentVersion).toBe(state.doc.contentVersion + 1);
    // 计划由新顺序映射：页位 1 变成原第二页，被移动的首页现在在局部页位 3
    expect(next.doc.plan!.signatures[0].slotToPageId[1]).toBe(secondId);
    expect(next.doc.plan!.signatures[0].slotToPageId[3]).toBe(firstId);
  });

  it('删除正文改变空白：18 页删 1 页后 12+8 方案变 3 空白', () => {
    const state = freshState();
    const targetId = state.doc.pageOrder[0];
    const next = projectReducer(state, { type: 'deletePage', pageId: targetId });
    expect(next.doc.pageOrder).toHaveLength(17);
    // 12+8 容量 20 - 17 = 3 空白
    expect(next.doc.plan!.stats.blankCount).toBe(3);
    expect(validatePlan(next.doc.plan!).ok).toBe(true);
  });

  it('确认定稿后再改份数，计划转待重审且保留旧快照', () => {
    let state = freshState();
    state = projectReducer(state, { type: 'confirmProof' });
    expect(state.doc.proofStatus).toBe('confirmed');
    expect(state.doc.confirmedSnapshot).not.toBeNull();
    const snapshot = state.doc.confirmedSnapshot!;

    state = projectReducer(state, { type: 'setCopies', copies: 3 });
    expect(state.doc.proofStatus).toBe('pending-review');
    // 旧快照仍在，旧文件仍可对应旧内容
    expect(state.doc.confirmedSnapshot).toEqual(snapshot);
    expect(state.doc.copies).toBe(3);
  });

  it('确认定稿后换页（编辑文字）同样转待重审', () => {
    let state = freshState();
    state = projectReducer(state, { type: 'confirmProof' });
    const pageId = state.doc.pageOrder[0];
    state = projectReducer(state, {
      type: 'updatePage',
      pageId,
      patch: { title: '改过的标题' },
    });
    expect(state.doc.proofStatus).toBe('pending-review');
  });

  it('超限方案确认被拦截并返回错误，状态保持草稿', () => {
    let state = freshState();
    state = projectReducer(state, { type: 'setTimeLimit', timeLimit: 5 });
    const blocked = projectReducer(state, { type: 'confirmProof' });
    expect(blocked.doc.proofStatus).toBe('draft');
    expect(blocked.confirmError).toContain('工时');
  });

  it('份数小于 1 会被归一化，非法输入不产生 NaN', () => {
    const state = freshState();
    const next = projectReducer(state, { type: 'setCopies', copies: Number('abc') });
    expect(next.doc.copies).toBeGreaterThanOrEqual(1);
  });
});

describe('专色校样状态机：版本门控与分类错误', () => {
  it('spotEnsure 懒建空校样，重复执行是空操作', () => {
    const { state, pageId } = stateWithProof();
    const proof = state.doc.spotProofs[pageId];
    expect(proof.gridW).toBe(8);
    expect(proof.gridH).toBe(6);
    expect(proof.version).toBe(1);
    expect(proof.primitives).toHaveLength(0);
    const again = projectReducer(state, { type: 'spotEnsure', pageId });
    expect(again).toBe(state);
  });

  it('载入 4×4 挖空算例：C 12 格、M 4 格；叠印算例：C 16、M 4', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    expect(inkCounts(state, pageId)).toEqual({ C: 12, M: 4 });
    expect(state.doc.spotProofs[pageId].version).toBe(2);

    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'overprint' });
    expect(inkCounts(state, pageId)).toEqual({ C: 16, M: 4 });
    expect(state.doc.spotProofs[pageId].version).toBe(3);
  });

  it('调换图元次序后旧墨版重算：满版挖空 C 清掉 M', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'overprint' });
    expect(inkCounts(state, pageId)).toEqual({ C: 16, M: 4 });
    const mId = state.doc.spotProofs[pageId].primitives[1].id;
    // M 向底层移一位 → 满版挖空 C 压到最顶层
    state = projectReducer(state, { type: 'spotReorder', pageId, primId: mId, dir: 'down' });
    expect(inkCounts(state, pageId)).toEqual({ C: 16, M: 0 });
    expect(state.doc.spotProofs[pageId].version).toBe(3);
  });

  it('非法色名、负尺寸、裁空分别提示且不改动图元', () => {
    let { state, pageId } = stateWithProof();
    const versionBefore = state.doc.spotProofs[pageId].version;

    let next = projectReducer(state, {
      type: 'spotAdd',
      pageId,
      draft: { ink: 'K', mode: 'knockout', x: 0, y: 0, w: 1, h: 1 },
    });
    expect(next.spotError).toContain('非法色名');
    expect(next.spotError).toContain('黑色');
    expect(next.doc.spotProofs[pageId].primitives).toHaveLength(0);

    next = projectReducer(state, {
      type: 'spotAdd',
      pageId,
      draft: { ink: 'C', mode: 'knockout', x: 0, y: 0, w: -2, h: 1 },
    });
    expect(next.spotError).toContain('负尺寸');

    next = projectReducer(state, {
      type: 'spotAdd',
      pageId,
      draft: { ink: 'C', mode: 'knockout', x: 100, y: 0, w: 2, h: 1 },
    });
    expect(next.spotError).toContain('裁空');

    next = projectReducer(state, {
      type: 'spotAdd',
      pageId,
      draft: { ink: 'C', mode: 'knockout', x: 0.5, y: 0, w: 2, h: 1 },
    });
    expect(next.spotError).toContain('整数');

    expect(state.doc.spotProofs[pageId].version).toBe(versionBefore);
  });

  it('确认门控：未核对此版不能确认；核对后确认同一图元版本', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });

    // 未核对直接确认 → 拦截
    let next = projectReducer(state, { type: 'spotConfirm', pageId });
    expect(next.spotError).toContain('尚未核对');
    expect(next.doc.spotProofs[pageId].confirmedVersion).toBeNull();

    // 核对此版 → 确认成功
    state = projectReducer(state, { type: 'spotReview', pageId });
    state = projectReducer(state, { type: 'spotConfirm', pageId });
    const proof = state.doc.spotProofs[pageId];
    expect(proof.confirmedVersion).toBe(proof.version);
    expect(spotPlateStatus(proof)).toBe('confirmed');
  });

  it('确认后任何编辑（含调序、改属性）使墨版转待重审', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    state = projectReducer(state, { type: 'spotReview', pageId });
    state = projectReducer(state, { type: 'spotConfirm', pageId });

    const primId = state.doc.spotProofs[pageId].primitives[1].id;
    state = projectReducer(state, {
      type: 'spotUpdate',
      pageId,
      primId,
      patch: { mode: 'overprint' },
    });
    const proof = state.doc.spotProofs[pageId];
    expect(spotPlateStatus(proof)).toBe('pending-review');
    // 旧墨版必须重算：叠印后 C 恢复 16 格
    expect(inkCounts(state, pageId)).toEqual({ C: 16, M: 4 });
    // 待重审状态下确认被拦截
    const blocked = projectReducer(state, { type: 'spotConfirm', pageId });
    expect(blocked.spotError).toContain('尚未核对');
  });

  it('撤销/重做同样推进版本：撤销后只可确认同一图元版本', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    state = projectReducer(state, { type: 'spotReview', pageId });
    state = projectReducer(state, { type: 'spotConfirm', pageId });
    const confirmedVersion = state.doc.spotProofs[pageId].version;

    state = projectReducer(state, { type: 'spotUndo', pageId });
    const proof = state.doc.spotProofs[pageId];
    expect(proof.primitives).toHaveLength(0);
    expect(proof.version).toBe(confirmedVersion + 1);
    expect(spotPlateStatus(proof)).toBe('pending-review');
    // 撤销后未重新核对 → 确认拦截
    const blocked = projectReducer(state, { type: 'spotConfirm', pageId });
    expect(blocked.spotError).toContain('尚未核对');

    // 重做恢复图元，但版本继续推进，仍需重新核对
    state = projectReducer(state, { type: 'spotRedo', pageId });
    expect(state.doc.spotProofs[pageId].primitives).toHaveLength(2);
    expect(state.doc.spotProofs[pageId].version).toBe(confirmedVersion + 2);
    state = projectReducer(state, { type: 'spotReview', pageId });
    state = projectReducer(state, { type: 'spotConfirm', pageId });
    expect(spotPlateStatus(state.doc.spotProofs[pageId])).toBe('confirmed');
  });

  it('快速拖动逐次提交，每次落点都推进版本并需重新核对', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    state = projectReducer(state, { type: 'spotReview', pageId });
    state = projectReducer(state, { type: 'spotConfirm', pageId });
    const mId = state.doc.spotProofs[pageId].primitives[1].id;
    const v0 = state.doc.spotProofs[pageId].version;

    // 模拟快拖：连续 5 次落点提交
    for (let i = 0; i < 5; i += 1) {
      state = projectReducer(state, { type: 'spotMove', pageId, primId: mId, x: i % 2, y: 0 });
    }
    const proof = state.doc.spotProofs[pageId];
    expect(proof.version).toBe(v0 + 5);
    expect(spotPlateStatus(proof)).toBe('pending-review');
    const blocked = projectReducer(state, { type: 'spotConfirm', pageId });
    expect(blocked.spotError).toContain('尚未核对');
  });

  it('换源页不影响其它页的版本：A 页核对后，编辑 B 页，A 页仍可确认同一版本', () => {
    let { state } = stateWithProof();
    const pageA = state.doc.pageOrder[0];
    const pageB = state.doc.pageOrder[1];

    state = projectReducer(state, { type: 'spotLoadExample', pageId: pageA, mode: 'knockout' });
    state = projectReducer(state, { type: 'spotReview', pageId: pageA });

    // 换到 B 页并编辑
    state = projectReducer(state, { type: 'spotEnsure', pageId: pageB });
    state = projectReducer(state, {
      type: 'spotAdd',
      pageId: pageB,
      draft: { ink: 'M', mode: 'overprint', x: 0, y: 0, w: 2, h: 2 },
    });

    // A 页版本未被触碰，确认同一图元版本成功
    state = projectReducer(state, { type: 'spotConfirm', pageId: pageA });
    expect(state.doc.spotProofs[pageA].confirmedVersion).toBe(
      state.doc.spotProofs[pageA].version,
    );
    expect(spotPlateStatus(state.doc.spotProofs[pageB])).toBe('draft');
  });

  it('网格调整：会把图元裁空的尺寸被拒绝并提示', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    // M 在 (1,1) 2×2：网格缩到 1×1 时 M 完全裁空
    const blocked = projectReducer(state, { type: 'spotResizeGrid', pageId, gridW: 1, gridH: 1 });
    expect(blocked.spotError).toContain('裁空');
    expect(blocked.doc.spotProofs[pageId].gridW).toBe(4);

    // 合法调整：版本推进
    const v0 = state.doc.spotProofs[pageId].version;
    state = projectReducer(state, { type: 'spotResizeGrid', pageId, gridW: 6, gridH: 6 });
    expect(state.doc.spotProofs[pageId].gridW).toBe(6);
    expect(state.doc.spotProofs[pageId].version).toBe(v0 + 1);

    // 超上限与负尺寸分别提示
    expect(
      projectReducer(state, { type: 'spotResizeGrid', pageId, gridW: 1000, gridH: 6 }).spotError,
    ).toContain('最大');
    expect(
      projectReducer(state, { type: 'spotResizeGrid', pageId, gridW: -1, gridH: 6 }).spotError,
    ).toContain('网格');
  });

  it('删除源页级联清理专色校样与撤销栈', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    expect(state.spotHistory[pageId].undo.length).toBeGreaterThan(0);
    state = projectReducer(state, { type: 'deletePage', pageId });
    expect(state.doc.spotProofs[pageId]).toBeUndefined();
    expect(state.spotHistory[pageId]).toBeUndefined();
  });

  it('专色编辑不影响主校样状态与正文指纹版本', () => {
    let { state, pageId } = stateWithProof();
    state = projectReducer(state, { type: 'confirmProof' });
    expect(state.doc.proofStatus).toBe('confirmed');
    const contentVersion = state.doc.contentVersion;
    state = projectReducer(state, { type: 'spotLoadExample', pageId, mode: 'knockout' });
    expect(state.doc.proofStatus).toBe('confirmed');
    expect(state.doc.contentVersion).toBe(contentVersion);
  });
});
