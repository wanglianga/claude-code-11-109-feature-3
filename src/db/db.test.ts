import { beforeEach, describe, expect, it } from 'vitest';
import {
  deleteExport,
  getAllExports,
  getProject,
  putExport,
  putProject,
  resetDatabase,
} from './indexeddb';
import { createProject, parseImport, toExport } from './project';
import type { StoredExport } from './indexeddb';

describe('IndexedDB 工程持久化', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it('工程可写入并按 id 读回，字段完整', async () => {
    const doc = createProject('持久化订单');
    await putProject(doc);
    const loaded = await getProject(doc.id);
    expect(loaded).toBeDefined();
    expect(loaded!.name).toBe('持久化订单');
    expect(loaded!.pages).toHaveLength(18);
    expect(loaded!.pageOrder).toHaveLength(18);
  });

  it('两阶段保存标记可被读回：模拟保存中关页后恢复检测', async () => {
    const doc = createProject('中断订单');
    // 第一阶段：写入 saveInProgress=true 后“关页”，第二阶段未执行
    await putProject({ ...doc, saveInProgress: true });
    const interrupted = await getProject(doc.id);
    expect(interrupted!.saveInProgress).toBe(true);

    // 重新打开后清除标记并完整保存
    await putProject({ ...doc, saveInProgress: false });
    const recovered = await getProject(doc.id);
    expect(recovered!.saveInProgress).toBe(false);
    expect(recovered!.pages).toHaveLength(18);
  });

  it('定稿文件独立存储，后续工程改动不影响旧文件快照', async () => {
    const doc = createProject('定稿订单');
    const exportRecord: StoredExport = {
      id: 'export_old',
      projectId: doc.id,
      projectName: doc.name,
      createdAt: 1000,
      fingerprint: 'old-fingerprint',
      payload: toExport(doc),
    };
    await putExport(exportRecord);

    // 工程随后删页并改变顺序
    const changed = {
      ...doc,
      pages: doc.pages.slice(0, 10),
      pageOrder: doc.pageOrder.slice(0, 10),
    };
    await putProject(changed);

    const files = await getAllExports();
    expect(files).toHaveLength(1);
    expect(files[0].fingerprint).toBe('old-fingerprint');
    expect(files[0].payload.project.pages).toHaveLength(18);

    await deleteExport('export_old');
    expect(await getAllExports()).toHaveLength(0);
  });
});

describe('工程 JSON 导出与重开', () => {
  it('导出再导入得到等价工程，确认态重开后转为待重审', () => {
    const doc = { ...createProject('往返订单'), proofStatus: 'confirmed' as const };
    const json = JSON.stringify(toExport(doc));
    const reopened = parseImport(json);
    expect(reopened.id).toBe(doc.id);
    expect(reopened.pageOrder).toEqual(doc.pageOrder);
    expect(reopened.pages.map((p) => p.id)).toEqual(doc.pages.map((p) => p.id));
    expect(reopened.proofStatus).toBe('pending-review');
    expect(reopened.saveInProgress).toBe(false);
  });

  it('损坏文件被拒绝并给出中文错误', () => {
    expect(() => parseImport('{not json')).toThrow(/合法 JSON/);
    expect(() => parseImport(JSON.stringify({ hello: 1 }))).toThrow(/必需字段/);
    const doc = createProject('坏顺序');
    const bad = {
      format: 'imposition-workbench-json',
      schemaVersion: 1,
      exportedAt: 0,
      project: { ...doc, pageOrder: [doc.pageOrder[0]] },
    };
    expect(() => parseImport(JSON.stringify(bad))).toThrow(/不一致/);
  });
});

describe('专色校样持久化与迁移', () => {
  it('schemaVersion 1 旧档迁移：补空专色集合', async () => {
    const { migrateDocument, SCHEMA_VERSION } = await import('./project');
    const legacy = createProject('旧档') as unknown as Record<string, unknown>;
    delete legacy.spotProofs;
    legacy.schemaVersion = 1;
    const migrated = migrateDocument(legacy as never);
    expect(migrated.spotProofs).toEqual({});
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('重开工程：已确认墨版转待重审，墨位与来源数据原样保留', async () => {
    const { computeSeparations, countInked, rasterizeSeparations, spotPlateStatus } =
      await import('../domain/spot');
    const doc = createProject('专色往返');
    const pageId = doc.pageOrder[0];
    const proof = {
      pageId,
      gridW: 4,
      gridH: 4,
      primitives: [
        { id: 'prim_c', ink: 'C' as const, mode: 'knockout' as const, x: 0, y: 0, w: 4, h: 4 },
        { id: 'prim_m', ink: 'M' as const, mode: 'knockout' as const, x: 1, y: 1, w: 2, h: 2 },
      ],
      version: 5,
      reviewedVersion: 5,
      confirmedVersion: 5,
      confirmedAt: 1234,
      lastConfirmed: null,
    };
    doc.spotProofs = { [pageId]: proof };
    const before = countInked(
      rasterizeSeparations(computeSeparations(4, 4, proof.primitives)),
    );

    const reopened = parseImport(JSON.stringify(toExport(doc)));
    const reopenedProof = reopened.spotProofs[pageId];
    // 待重审：确认标记降级，版本与图元原样保留
    expect(reopenedProof.confirmedVersion).toBeNull();
    expect(reopenedProof.reviewedVersion).toBeNull();
    expect(reopenedProof.lastConfirmed).toEqual({ version: 5, at: 1234 });
    expect(spotPlateStatus(reopenedProof)).toBe('pending-review');
    expect(reopenedProof.version).toBe(5);
    expect(reopenedProof.primitives).toEqual(proof.primitives);
    // 核墨位：重开后重算的分版与重开前逐格相同
    const after = countInked(
      rasterizeSeparations(computeSeparations(4, 4, reopenedProof.primitives)),
    );
    expect(after).toEqual(before);
    expect(after).toEqual({ C: 12, M: 4 });
  });

  it('专色数据损坏（非法色名）的工程被拒绝并指明位置', () => {
    const doc = createProject('坏专色');
    const pageId = doc.pageOrder[0];
    doc.spotProofs = {
      [pageId]: {
        pageId,
        gridW: 4,
        gridH: 4,
        primitives: [
          { id: 'p1', ink: 'K', mode: 'knockout', x: 0, y: 0, w: 1, h: 1 },
        ] as never,
        version: 1,
        reviewedVersion: null,
        confirmedVersion: null,
        confirmedAt: null,
        lastConfirmed: null,
      },
    };
    expect(() => parseImport(JSON.stringify(toExport(doc)))).toThrow(/专色校样.*非法色名/);
  });

  it('IndexedDB 往返完整保留专色校样', async () => {
    const doc = createProject('专色落盘');
    const pageId = doc.pageOrder[0];
    doc.spotProofs = {
      [pageId]: {
        pageId,
        gridW: 4,
        gridH: 4,
        primitives: [
          { id: 'prim_c', ink: 'C', mode: 'knockout', x: 0, y: 0, w: 4, h: 4 },
          { id: 'prim_m', ink: 'M', mode: 'overprint', x: 1, y: 1, w: 2, h: 2 },
        ],
        version: 3,
        reviewedVersion: 3,
        confirmedVersion: 3,
        confirmedAt: 42,
        lastConfirmed: null,
      },
    };
    await putProject(doc);
    const loaded = await getProject(doc.id);
    expect(loaded!.spotProofs[pageId]).toEqual(doc.spotProofs[pageId]);
  });
});
