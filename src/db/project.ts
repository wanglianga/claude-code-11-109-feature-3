import type { LogicPage, ProjectDocument, ProjectExport } from '../domain/types';
import { createPlan } from '../domain/planner';
import { normalizePrimitive, SpotError, type SpotProof } from '../domain/spot';

export const SCHEMA_VERSION = 2;

export function createId(prefix: string): string {
  // crypto.randomUUID 在所有现代浏览器与 jsdom 中可用
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

/** 新建工程时的示例页：以文字和矩形构成样页 */
export function createSamplePages(count = 18): LogicPage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: createId('page'),
    title: `样页 ${i + 1}`,
    body: `这是第 ${i + 1} 页的正文段落，用于演示拼版页位。生产员可在左侧编辑文字、拖动调整顺序。`,
  }));
}

export function createBlankPage(index: number): LogicPage {
  return {
    id: createId('page'),
    title: `新页 ${index}`,
    body: '请在此输入正文内容。',
  };
}

export function createProject(name = '未命名订单'): ProjectDocument {
  const pages = createSamplePages();
  const now = Date.now();
  const pageOrder = pages.map((p) => p.id);
  // 新建即派生计划，保证首屏在任何用户操作前就有完整拼版与工时
  const plan = createPlan({
    pageOrder,
    copies: 1,
    blankLimit: 6,
    timeLimit: 22,
    strategy: 'paper-first',
  });
  return {
    id: createId('proj'),
    name,
    pages,
    pageOrder,
    copies: 1,
    blankLimit: 6,
    timeLimit: 22,
    strategy: 'paper-first',
    plan,
    proofStatus: 'draft',
    confirmedSnapshot: null,
    spotProofs: {},
    contentVersion: 1,
    updatedAt: now,
    createdAt: now,
    saveInProgress: false,
    schemaVersion: SCHEMA_VERSION,
  };
}

export function toExport(doc: ProjectDocument): ProjectExport {
  return {
    format: 'imposition-workbench-json',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: Date.now(),
    project: structuredClone(doc),
  };
}

/**
 * 旧版本工程迁移：schemaVersion 1 没有专色校样集合，补空表并升级版本号。
 * 从 IndexedDB 读到的旧档与导入的旧 JSON 都走这里。
 */
export function migrateDocument(doc: ProjectDocument): ProjectDocument {
  const spotProofs =
    doc.spotProofs && typeof doc.spotProofs === 'object' ? doc.spotProofs : {};
  return { ...doc, spotProofs, schemaVersion: SCHEMA_VERSION };
}

/** 校验一份专色校样的结构；非法数据抛出中文错误（损坏拒绝，不默认按黑色处理） */
function sanitizeSpotProof(proof: SpotProof, pageId: string): SpotProof {
  if (!Number.isInteger(proof.gridW) || !Number.isInteger(proof.gridH) ||
      proof.gridW < 1 || proof.gridH < 1) {
    throw new Error(`专色校样（页 ${pageId}）网格尺寸非法：${proof.gridW}×${proof.gridH}`);
  }
  if (!Array.isArray(proof.primitives)) {
    throw new Error(`专色校样（页 ${pageId}）图元列表损坏`);
  }
  const primitives = proof.primitives.map((p, i) => {
    try {
      return normalizePrimitive(p, proof.gridW, proof.gridH, String(p.id ?? `prim_${i}`));
    } catch (err) {
      const reason = err instanceof SpotError ? err.message : String(err);
      throw new Error(`专色校样（页 ${pageId}）第 ${i + 1} 个图元非法：${reason}`);
    }
  });
  return {
    pageId,
    gridW: proof.gridW,
    gridH: proof.gridH,
    primitives,
    version: Number.isInteger(proof.version) && proof.version >= 1 ? proof.version : 1,
    reviewedVersion: typeof proof.reviewedVersion === 'number' ? proof.reviewedVersion : null,
    confirmedVersion: typeof proof.confirmedVersion === 'number' ? proof.confirmedVersion : null,
    confirmedAt: typeof proof.confirmedAt === 'number' ? proof.confirmedAt : null,
    lastConfirmed:
      proof.lastConfirmed && typeof proof.lastConfirmed.version === 'number'
        ? { version: proof.lastConfirmed.version, at: proof.lastConfirmed.at }
        : null,
  };
}

/** 重开工程：已确认的墨版一律转为「待重审」，确认记录保留为 lastConfirmed 供展示 */
function downgradeSpotProofs(spotProofs: Record<string, SpotProof>): Record<string, SpotProof> {
  const out: Record<string, SpotProof> = {};
  for (const [pageId, proof] of Object.entries(spotProofs)) {
    if (proof.confirmedVersion !== null) {
      out[pageId] = {
        ...proof,
        lastConfirmed: { version: proof.confirmedVersion, at: proof.confirmedAt ?? 0 },
        confirmedVersion: null,
        confirmedAt: null,
        reviewedVersion: null,
      };
    } else {
      out[pageId] = { ...proof, reviewedVersion: null };
    }
  }
  return out;
}

/** 重开工程 JSON：做最基本的结构校验，失败时抛出带中文说明的错误 */
export function parseImport(jsonText: string): ProjectDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    throw new Error('文件不是合法 JSON，无法打开');
  }
  const container = raw as Partial<ProjectExport>;
  const doc = (
    container && container.format === 'imposition-workbench-json'
      ? container.project
      : raw
  ) as Partial<ProjectDocument> | undefined;

  if (!doc || typeof doc.id !== 'string' || !Array.isArray(doc.pages)) {
    throw new Error('缺少工程必需字段（id / pages），不是本工作台的工程文件');
  }
  if (!Array.isArray(doc.pageOrder) || doc.pageOrder.length !== doc.pages.length) {
    throw new Error('正文顺序 pageOrder 与页面列表不一致，工程文件已损坏');
  }
  const ids = new Set(doc.pages.map((p) => p.id));
  if (ids.size !== doc.pages.length) {
    throw new Error('页面 id 存在重复，工程文件已损坏');
  }
  if (!doc.pageOrder.every((id) => ids.has(id))) {
    throw new Error('pageOrder 引用了不存在的页面，工程文件已损坏');
  }
  // 重开的工程视为待重审：即使带有 confirmedSnapshot，也需要重新确认
  const incoming = migrateDocument(doc as ProjectDocument);
  const spotProofs: Record<string, SpotProof> = {};
  for (const [pageId, proof] of Object.entries(incoming.spotProofs)) {
    spotProofs[pageId] = sanitizeSpotProof(proof, pageId);
  }
  // 专色墨版同样：重开后已确认的一律转「待重审」，墨位与来源数据原样保留
  return {
    ...incoming,
    spotProofs: downgradeSpotProofs(spotProofs),
    saveInProgress: false,
    proofStatus:
      incoming.proofStatus === 'confirmed'
        ? 'pending-review'
        : incoming.proofStatus ?? 'draft',
  };
}
