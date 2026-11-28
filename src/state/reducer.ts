import { computeFingerprint } from '../domain/fingerprint';
import { createPlan } from '../domain/planner';
import {
  SpotError,
  clipRect,
  createEmptySpotProof,
  normalizePrimitive,
  validateGridSize,
  workedExamplePrimitives,
  type SpotDraft,
  type SpotMode,
  type SpotPrimitive,
  type SpotProof,
} from '../domain/spot';
import type {
  LogicPage,
  PlanStrategy,
  ProjectDocument,
  ProofStatus,
} from '../domain/types';
import { validatePlan } from '../domain/validate';
import { createBlankPage, createId, migrateDocument } from '../db/project';

export type ProjectAction =
  | { type: 'load'; doc: ProjectDocument }
  | { type: 'replace'; doc: ProjectDocument }
  | { type: 'rename'; name: string }
  | { type: 'addPage' }
  | { type: 'deletePage'; pageId: string }
  | { type: 'updatePage'; pageId: string; patch: Partial<Pick<LogicPage, 'title' | 'body'>> }
  | { type: 'movePage'; fromIndex: number; toIndex: number }
  | { type: 'setCopies'; copies: number }
  | { type: 'setBlankLimit'; blankLimit: number }
  | { type: 'setTimeLimit'; timeLimit: number | null }
  | { type: 'setStrategy'; strategy: PlanStrategy }
  | { type: 'confirmProof' }
  | { type: 'clearRecoveryFlag' }
  | { type: 'spotEnsure'; pageId: string }
  | { type: 'spotLoadExample'; pageId: string; mode: SpotMode }
  | { type: 'spotResizeGrid'; pageId: string; gridW: number; gridH: number }
  | { type: 'spotAdd'; pageId: string; draft: SpotDraft }
  | { type: 'spotUpdate'; pageId: string; primId: string; patch: Partial<SpotDraft> }
  | { type: 'spotMove'; pageId: string; primId: string; x: number; y: number }
  | { type: 'spotReorder'; pageId: string; primId: string; dir: 'up' | 'down' }
  | { type: 'spotDelete'; pageId: string; primId: string }
  | { type: 'spotUndo'; pageId: string }
  | { type: 'spotRedo'; pageId: string }
  | { type: 'spotReview'; pageId: string }
  | { type: 'spotConfirm'; pageId: string };

/** 专色撤销快照：图元栈与网格尺寸（撤销/重做本身也会让版本 +1） */
export interface SpotSnapshot {
  gridW: number;
  gridH: number;
  primitives: SpotPrimitive[];
}

export interface ReducerResult {
  doc: ProjectDocument;
  /** confirmProof 被拦截时的错误信息 */
  confirmError: string | null;
  /** 专色编辑的分类错误（非法色名 / 负尺寸 / 裁空 / 未核对版本等） */
  spotError: string | null;
  /** 专色撤销/重做栈（会话内有效，不持久化）；键为 LogicPage.id */
  spotHistory: Record<string, { undo: SpotSnapshot[]; redo: SpotSnapshot[] }>;
}

function pagesInOrder(doc: ProjectDocument): LogicPage[] {
  const byId = new Map(doc.pages.map((p) => [p.id, p]));
  return doc.pageOrder.map((id) => byId.get(id)!).filter(Boolean);
}

/** 重新派生计划；任何影响拼版的变更都走这里，保证计划始终由真实页映射算出 */
function withReplan(base: ProjectDocument): ProjectDocument {
  const plan = createPlan({
    pageOrder: base.pageOrder,
    copies: base.copies,
    blankLimit: base.blankLimit,
    timeLimit: base.timeLimit,
    strategy: base.strategy,
  });
  return { ...base, plan };
}

/**
 * 内容/参数变更后的统一收口：
 * - 重新生成计划
 * - 已定稿的校样一律转「待重审」，旧快照保留（旧文件仍对应旧内容）
 * - contentVersion 递增
 */
function applyContentChange(base: ProjectDocument, patch: Partial<ProjectDocument>): ProjectDocument {
  const next: ProjectDocument = {
    ...base,
    ...patch,
    updatedAt: Date.now(),
    contentVersion: base.contentVersion + 1,
  };
  if (base.proofStatus === 'confirmed') {
    next.proofStatus = 'pending-review';
  }
  return withReplan(next);
}

/* ------------------------------------------------------------------ */
/* 专色校样：版本门控（撤销/换源页/快拖后只可确认同一图元版本）          */
/* ------------------------------------------------------------------ */

function snapshotOf(proof: SpotProof): SpotSnapshot {
  return {
    gridW: proof.gridW,
    gridH: proof.gridH,
    primitives: proof.primitives.map((p) => ({ ...p })),
  };
}

function getProof(doc: ProjectDocument, pageId: string): SpotProof | null {
  return doc.spotProofs[pageId] ?? null;
}

function withProof(doc: ProjectDocument, proof: SpotProof): ProjectDocument {
  return {
    ...doc,
    spotProofs: { ...doc.spotProofs, [proof.pageId]: proof },
    updatedAt: Date.now(),
  };
}

/**
 * 专色图元变更的统一收口：
 * - 当前状态压入撤销栈、清空重做栈
 * - 图元版本 +1（已确认/已核对的旧版本随之失效，墨版转「待重审」）
 * - 专色变更不影响正文指纹与主校样状态（两套确认相互独立）
 */
function applySpotChange(
  prev: ReducerResult,
  pageId: string,
  next: { gridW: number; gridH: number; primitives: SpotPrimitive[] },
): ReducerResult {
  const proof = getProof(prev.doc, pageId);
  if (!proof) {
    return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
  }
  const history = prev.spotHistory[pageId] ?? { undo: [], redo: [] };
  const updated: SpotProof = {
    ...proof,
    gridW: next.gridW,
    gridH: next.gridH,
    primitives: next.primitives,
    version: proof.version + 1,
  };
  return {
    doc: withProof(prev.doc, updated),
    confirmError: null,
    spotError: null,
    spotHistory: {
      ...prev.spotHistory,
      [pageId]: { undo: [...history.undo, snapshotOf(proof)], redo: [] },
    },
  };
}

/** 把 SpotError 转成界面分类提示；其它异常继续抛出 */
function guardSpot(prev: ReducerResult, run: () => ReducerResult): ReducerResult {
  try {
    return run();
  } catch (err) {
    if (err instanceof SpotError) {
      return { ...prev, spotError: err.message };
    }
    throw err;
  }
}

export function projectReducer(prev: ReducerResult, action: ProjectAction): ReducerResult {
  switch (action.type) {
    case 'load':
    case 'replace':
      // 旧版本档案先迁移（补专色集合），撤销栈不跨会话保留
      return {
        doc: withReplan(migrateDocument(action.doc)),
        confirmError: null,
        spotError: null,
        spotHistory: {},
      };

    case 'rename':
      return {
        ...prev,
        doc: { ...prev.doc, name: action.name, updatedAt: Date.now() },
        confirmError: null,
      };

    case 'addPage': {
      const page = createBlankPage(prev.doc.pages.length + 1);
      const doc = applyContentChange(prev.doc, {
        pages: [...prev.doc.pages, page],
        pageOrder: [...prev.doc.pageOrder, page.id],
      });
      return { ...prev, doc, confirmError: null };
    }

    case 'deletePage': {
      const pages = prev.doc.pages.filter((p) => p.id !== action.pageId);
      const pageOrder = prev.doc.pageOrder.filter((id) => id !== action.pageId);
      // 级联清理该页的专色校样与撤销栈
      const spotProofs = { ...prev.doc.spotProofs };
      delete spotProofs[action.pageId];
      const spotHistory = { ...prev.spotHistory };
      delete spotHistory[action.pageId];
      return {
        doc: applyContentChange({ ...prev.doc, spotProofs }, { pages, pageOrder }),
        confirmError: null,
        spotError: null,
        spotHistory,
      };
    }

    case 'updatePage': {
      const pages = prev.doc.pages.map((p) =>
        p.id === action.pageId ? { ...p, ...action.patch } : p,
      );
      // 文字内容变化也会使定稿失效（指纹包含标题与正文）
      return {
        ...prev,
        doc: applyContentChange(prev.doc, { pages }),
        confirmError: null,
      };
    }

    case 'movePage': {
      const { fromIndex, toIndex } = action;
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.doc.pageOrder.length ||
        toIndex >= prev.doc.pageOrder.length
      ) {
        // 连续拖同页（落到原位）是合法空操作，状态保持不变
        return prev;
      }
      const order = [...prev.doc.pageOrder];
      const [moved] = order.splice(fromIndex, 1);
      order.splice(toIndex, 0, moved);
      return {
        ...prev,
        doc: applyContentChange(prev.doc, { pageOrder: order }),
        confirmError: null,
      };
    }

    case 'setCopies': {
      const copies = Math.max(1, Math.floor(action.copies) || 1);
      if (copies === prev.doc.copies) return prev;
      return { ...prev, doc: applyContentChange(prev.doc, { copies }), confirmError: null };
    }

    case 'setBlankLimit': {
      const blankLimit = Math.max(0, Math.floor(action.blankLimit) || 0);
      if (blankLimit === prev.doc.blankLimit) return prev;
      return { ...prev, doc: applyContentChange(prev.doc, { blankLimit }), confirmError: null };
    }

    case 'setTimeLimit': {
      return {
        ...prev,
        doc: applyContentChange(prev.doc, { timeLimit: action.timeLimit }),
        confirmError: null,
      };
    }

    case 'setStrategy': {
      if (action.strategy === prev.doc.strategy) return prev;
      return {
        ...prev,
        doc: applyContentChange(prev.doc, { strategy: action.strategy }),
        confirmError: null,
      };
    }

    case 'confirmProof': {
      const plan = prev.doc.plan;
      if (!plan) {
        return { ...prev, confirmError: '计划尚未生成，不能确认' };
      }
      const result = validatePlan(plan);
      if (!result.ok) {
        // 超限不能确认：把全部校验原因返回给界面
        return { ...prev, confirmError: result.errors.join('；') };
      }
      const fingerprint = computeFingerprint({
        pagesInOrder: pagesInOrder(prev.doc),
        copies: prev.doc.copies,
      });
      const doc: ProjectDocument = {
        ...prev.doc,
        proofStatus: 'confirmed' satisfies ProofStatus,
        confirmedSnapshot: {
          fingerprint,
          pageCount: prev.doc.pageOrder.length,
          copies: prev.doc.copies,
          confirmedAt: Date.now(),
        },
        updatedAt: Date.now(),
      };
      return { ...prev, doc, confirmError: null };
    }

    case 'clearRecoveryFlag':
      return { ...prev, doc: { ...prev.doc, saveInProgress: false }, confirmError: null };

    /* ------------------------- 专色校样 ------------------------- */

    case 'spotEnsure': {
      if (getProof(prev.doc, action.pageId)) return prev;
      const proof = createEmptySpotProof(action.pageId);
      return { ...prev, doc: withProof(prev.doc, proof), spotError: null };
    }

    case 'spotLoadExample': {
      // 题面 4×4 标准算例：满铺 C + (1,1) 2×2 M（挖空/叠印两种预设）
      return guardSpot(prev, () => {
        const existing = getProof(prev.doc, action.pageId);
        const base = existing ?? createEmptySpotProof(action.pageId);
        const primitives = workedExamplePrimitives(action.mode, [
          createId('prim'),
          createId('prim'),
        ]);
        if (!existing) {
          const proof: SpotProof = { ...base, gridW: 4, gridH: 4, primitives };
          return { ...prev, doc: withProof(prev.doc, proof), spotError: null };
        }
        return applySpotChange(prev, action.pageId, { gridW: 4, gridH: 4, primitives });
      });
    }

    case 'spotResizeGrid': {
      return guardSpot(prev, () => {
        const proof = getProof(prev.doc, action.pageId);
        if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
        validateGridSize(action.gridW, action.gridH);
        const clippedOut = proof.primitives.filter(
          (p) => clipRect(p.x, p.y, p.w, p.h, action.gridW, action.gridH) === null,
        );
        if (clippedOut.length > 0) {
          const ids = clippedOut.map((p) => p.id).join('、');
          throw new SpotError(
            'CLIPPED_EMPTY',
            `网格改为 ${action.gridW}×${action.gridH} 后，图元 ${ids} 将完全裁空，已拒绝调整`,
          );
        }
        if (proof.gridW === action.gridW && proof.gridH === action.gridH) return prev;
        return applySpotChange(prev, action.pageId, {
          gridW: action.gridW,
          gridH: action.gridH,
          primitives: proof.primitives,
        });
      });
    }

    case 'spotAdd': {
      return guardSpot(prev, () => {
        const proof = getProof(prev.doc, action.pageId);
        if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
        const prim = normalizePrimitive(
          action.draft,
          proof.gridW,
          proof.gridH,
          createId('prim'),
        );
        // 新图元放在图元栈顶层
        return applySpotChange(prev, action.pageId, {
          gridW: proof.gridW,
          gridH: proof.gridH,
          primitives: [...proof.primitives, prim],
        });
      });
    }

    case 'spotUpdate': {
      return guardSpot(prev, () => {
        const proof = getProof(prev.doc, action.pageId);
        if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
        const index = proof.primitives.findIndex((p) => p.id === action.primId);
        if (index < 0) return { ...prev, spotError: `图元 ${action.primId} 不存在` };
        const merged = { ...proof.primitives[index], ...action.patch };
        const prim = normalizePrimitive(merged, proof.gridW, proof.gridH, action.primId);
        const primitives = proof.primitives.map((p, i) => (i === index ? prim : p));
        return applySpotChange(prev, action.pageId, {
          gridW: proof.gridW,
          gridH: proof.gridH,
          primitives,
        });
      });
    }

    case 'spotMove': {
      // 快速拖动的落点提交：一次拖动只产生一个版本
      return guardSpot(prev, () => {
        const proof = getProof(prev.doc, action.pageId);
        if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
        const current = proof.primitives.find((p) => p.id === action.primId);
        if (!current) return { ...prev, spotError: `图元 ${action.primId} 不存在` };
        if (current.x === action.x && current.y === action.y) return prev;
        const prim = normalizePrimitive(
          { ...current, x: action.x, y: action.y },
          proof.gridW,
          proof.gridH,
          action.primId,
        );
        const primitives = proof.primitives.map((p) => (p.id === action.primId ? prim : p));
        return applySpotChange(prev, action.pageId, {
          gridW: proof.gridW,
          gridH: proof.gridH,
          primitives,
        });
      });
    }

    case 'spotReorder': {
      // 调整图元叠放次序：up = 向顶层，down = 向底层；旧墨版随版本 +1 重算
      const proof = getProof(prev.doc, action.pageId);
      if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
      const index = proof.primitives.findIndex((p) => p.id === action.primId);
      if (index < 0) return { ...prev, spotError: `图元 ${action.primId} 不存在` };
      const target = action.dir === 'up' ? index + 1 : index - 1;
      if (target < 0 || target >= proof.primitives.length) return prev;
      const primitives = [...proof.primitives];
      [primitives[index], primitives[target]] = [primitives[target], primitives[index]];
      return applySpotChange(prev, action.pageId, {
        gridW: proof.gridW,
        gridH: proof.gridH,
        primitives,
      });
    }

    case 'spotDelete': {
      const proof = getProof(prev.doc, action.pageId);
      if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
      const primitives = proof.primitives.filter((p) => p.id !== action.primId);
      if (primitives.length === proof.primitives.length) return prev;
      return applySpotChange(prev, action.pageId, {
        gridW: proof.gridW,
        gridH: proof.gridH,
        primitives,
      });
    }

    case 'spotUndo':
    case 'spotRedo': {
      const proof = getProof(prev.doc, action.pageId);
      if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
      const history = prev.spotHistory[action.pageId] ?? { undo: [], redo: [] };
      const isUndo = action.type === 'spotUndo';
      const popFrom = isUndo ? history.undo : history.redo;
      if (popFrom.length === 0) return prev;
      const snapshot = popFrom[popFrom.length - 1];
      const rest = popFrom.slice(0, -1);
      const pushTo = [...(isUndo ? history.redo : history.undo), snapshotOf(proof)];
      const updated: SpotProof = {
        ...proof,
        gridW: snapshot.gridW,
        gridH: snapshot.gridH,
        primitives: snapshot.primitives,
        // 撤销/重做同样产生新版本：只可确认当前核对过的同一图元版本
        version: proof.version + 1,
      };
      return {
        doc: withProof(prev.doc, updated),
        confirmError: null,
        spotError: null,
        spotHistory: {
          ...prev.spotHistory,
          [action.pageId]: isUndo
            ? { undo: rest, redo: pushTo }
            : { undo: pushTo, redo: rest },
        },
      };
    }

    case 'spotReview': {
      const proof = getProof(prev.doc, action.pageId);
      if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
      if (proof.reviewedVersion === proof.version) return prev;
      const updated: SpotProof = { ...proof, reviewedVersion: proof.version };
      return { ...prev, doc: withProof(prev.doc, updated), spotError: null };
    }

    case 'spotConfirm': {
      const proof = getProof(prev.doc, action.pageId);
      if (!proof) return { ...prev, spotError: '该页还没有专色校样，请先选择源页' };
      if (proof.reviewedVersion !== proof.version) {
        return {
          ...prev,
          spotError:
            `当前图元版本 v${proof.version} 尚未核对：撤销、换源页、快速拖动或编辑后，` +
            '必须先「核对此版」，才能确认同一图元版本的墨版',
        };
      }
      const updated: SpotProof = {
        ...proof,
        confirmedVersion: proof.version,
        confirmedAt: Date.now(),
        lastConfirmed: null,
      };
      return { ...prev, doc: withProof(prev.doc, updated), spotError: null };
    }

    default:
      return prev;
  }
}

export { createId, pagesInOrder };
