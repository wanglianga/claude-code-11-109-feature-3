// 专色校样领域层：虚构 C/M 两种墨，不模拟真实色彩管理。
// 图元为整数网格上的不透明矩形，左闭右开 [x, x+w)、上闭下开 [y, y+h)，
// 超出页面的部分裁去；每个网格格对每种墨只取 0 或 1。
//
// 分版提供两种表示（题面允许任选，二者都实现并互相校验）：
//   1. 矩形布尔着墨区域（RegionEngine）：纯色页紧凑，交叠修改时切分合并；
//   2. 逐格颜色位（CellEngine）：覆盖/并集直接，但空白也占网格，输出轮廓需恢复。
// 基准对比见 spotBench.ts（npm run bench）。

/** 虚构墨的色名（仅此两种；其它色名一律报错，不默认按黑色处理） */
export const INK_NAMES = ['C', 'M'] as const;
export type InkName = (typeof INK_NAMES)[number];

export interface InkDef {
  name: InkName;
  label: string;
  /** 屏幕伪彩色：仅用于肉眼分版，不是色彩管理 */
  pseudo: string;
}

export const INK_DEFS: Record<InkName, InkDef> = {
  C: { name: 'C', label: '虚构青墨 C', pseudo: '#0e9bbd' },
  M: { name: 'M', label: '虚构品红墨 M', pseudo: '#d6336c' },
};

/** C+M 同格叠印时的组合伪彩（虚构，仅示意） */
export const PSEUDO_BOTH = '#5f3dc4';
/** 未着墨格的纸色 */
export const PAPER_COLOR = '#ffffff';

/** 图元属性：挖空 = 先清覆盖区各墨再涂本色；叠印 = 保留下层添本色 */
export type SpotMode = 'knockout' | 'overprint';

export const MODE_LABELS: Record<SpotMode, string> = {
  knockout: '挖空',
  overprint: '叠印',
};

/** 一个专色图元：整数网格上的不透明矩形（坐标为未裁剪的原值，裁剪在分版时发生） */
export interface SpotPrimitive {
  /** 稳定身份，撤销/重排/重开工程后不变 */
  id: string;
  ink: InkName;
  mode: SpotMode;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 每个逻辑页（源页）对应一份专色校样 */
export interface SpotProof {
  pageId: string;
  gridW: number;
  gridH: number;
  /** 图元栈：数组下标 0 在最底层，末尾在最顶层 */
  primitives: SpotPrimitive[];
  /** 图元版本：任何编辑/撤销/重做/调序/拖动落点都 +1 */
  version: number;
  /** 印前人员显式「核对此版」时的版本 */
  reviewedVersion: number | null;
  /** 已确认的图元版本；与 version 不一致即「待重审」 */
  confirmedVersion: number | null;
  confirmedAt: number | null;
  /** 重开工程前最近一次确认（重开后一律待重审，仅作展示） */
  lastConfirmed: { version: number; at: number } | null;
}

/** 墨版状态：确认只绑定同一图元版本，版本一变即待重审 */
export type SpotPlateStatus = 'draft' | 'pending-review' | 'confirmed';

export function spotPlateStatus(proof: SpotProof): SpotPlateStatus {
  if (proof.confirmedVersion !== null && proof.confirmedVersion === proof.version) {
    return 'confirmed';
  }
  if (proof.confirmedVersion !== null || proof.lastConfirmed !== null) {
    return 'pending-review';
  }
  return 'draft';
}

export function createEmptySpotProof(pageId: string, gridW = 8, gridH = 6): SpotProof {
  return {
    pageId,
    gridW,
    gridH,
    primitives: [],
    version: 1,
    reviewedVersion: null,
    confirmedVersion: null,
    confirmedAt: null,
    lastConfirmed: null,
  };
}

/** UI 允许的最大网格（更大负载由 npm run bench 的 1000×1000 基准覆盖） */
export const SPOT_GRID_MAX = 64;

/* ------------------------------------------------------------------ */
/* 校验：非法色名 / 非法属性 / 非整数 / 负尺寸 / 裁空 分别提示          */
/* ------------------------------------------------------------------ */

export type SpotErrorCode =
  | 'BAD_INK'
  | 'BAD_MODE'
  | 'NON_INTEGER'
  | 'BAD_SIZE'
  | 'CLIPPED_EMPTY'
  | 'BAD_GRID';

export class SpotError extends Error {
  readonly code: SpotErrorCode;
  constructor(code: SpotErrorCode, message: string) {
    super(message);
    this.name = 'SpotError';
    this.code = code;
  }
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 新增/编辑图元时的宽松输入（色名等可能是非法值，校验后给出分类提示） */
export interface SpotDraft {
  ink: string;
  mode: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export function isInkName(value: string): value is InkName {
  return (INK_NAMES as readonly string[]).includes(value);
}

/** 左闭右开、上闭下开裁剪：返回落在页面内的部分；完全在页外返回 null（裁空） */
export function clipRect(
  x: number,
  y: number,
  w: number,
  h: number,
  gridW: number,
  gridH: number,
): Rect | null {
  const nx = Math.max(x, 0);
  const ny = Math.max(y, 0);
  const nx2 = Math.min(x + w, gridW);
  const ny2 = Math.min(y + h, gridH);
  if (nx2 <= nx || ny2 <= ny) return null;
  return { x: nx, y: ny, w: nx2 - nx, h: ny2 - ny };
}

/** 校验网格尺寸本身（正整数、不超限） */
export function validateGridSize(gridW: number, gridH: number): void {
  if (!Number.isInteger(gridW) || !Number.isInteger(gridH)) {
    throw new SpotError('BAD_GRID', `网格尺寸必须是整数（收到 ${gridW}×${gridH}）`);
  }
  if (gridW < 1 || gridH < 1) {
    throw new SpotError('BAD_GRID', `网格尺寸必须为正（收到 ${gridW}×${gridH}），不能出现负尺寸`);
  }
  if (gridW > SPOT_GRID_MAX || gridH > SPOT_GRID_MAX) {
    throw new SpotError(
      'BAD_GRID',
      `网格最大 ${SPOT_GRID_MAX}×${SPOT_GRID_MAX}（收到 ${gridW}×${gridH}）；` +
        '更大负载请用 npm run bench 的 1000×1000 基准',
    );
  }
}

/**
 * 校验并规范化一个图元草稿。任何非法输入都抛出分类 SpotError，
 * 调用方必须拒绝该图元——不允许默认按黑色或其它墨处理。
 */
export function normalizePrimitive(
  draft: SpotDraft,
  gridW: number,
  gridH: number,
  id: string,
): SpotPrimitive {
  if (!isInkName(draft.ink)) {
    throw new SpotError(
      'BAD_INK',
      `非法色名「${draft.ink}」：仅支持虚构墨 C、M，该图元不会被默认按黑色处理`,
    );
  }
  if (draft.mode !== 'knockout' && draft.mode !== 'overprint') {
    throw new SpotError(
      'BAD_MODE',
      `非法属性「${draft.mode}」：仅支持 knockout（挖空）/ overprint（叠印）`,
    );
  }
  const nums: Array<[string, number]> = [
    ['x', draft.x],
    ['y', draft.y],
    ['宽', draft.w],
    ['高', draft.h],
  ];
  for (const [label, v] of nums) {
    if (typeof v !== 'number' || Number.isNaN(v) || !Number.isInteger(v)) {
      throw new SpotError(
        'NON_INTEGER',
        `坐标与尺寸必须是整数网格值：${label}=${String(v)} 不是整数`,
      );
    }
  }
  if (draft.w <= 0 || draft.h <= 0) {
    throw new SpotError(
      'BAD_SIZE',
      `负尺寸/零尺寸不允许：宽=${draft.w}、高=${draft.h}，必须为正整数`,
    );
  }
  if (clipRect(draft.x, draft.y, draft.w, draft.h, gridW, gridH) === null) {
    throw new SpotError(
      'CLIPPED_EMPTY',
      `裁空：矩形 (${draft.x},${draft.y}) ${draft.w}×${draft.h} 完全在 ` +
        `${gridW}×${gridH} 页面外，裁剪后没有任何着墨格`,
    );
  }
  return {
    id,
    ink: draft.ink,
    mode: draft.mode,
    x: draft.x,
    y: draft.y,
    w: draft.w,
    h: draft.h,
  };
}

/** 分版时取图元的页内部分；完全裁空说明数据已损坏（录入时已拦截） */
export function clipPrimitive(prim: SpotPrimitive, gridW: number, gridH: number): Rect {
  const r = clipRect(prim.x, prim.y, prim.w, prim.h, gridW, gridH);
  if (r === null) {
    throw new SpotError(
      'CLIPPED_EMPTY',
      `裁空：图元 ${prim.id} (${prim.x},${prim.y}) ${prim.w}×${prim.h} 完全在页面外`,
    );
  }
  return r;
}

/* ------------------------------------------------------------------ */
/* 表示一：矩形布尔着墨区域                                             */
/* ------------------------------------------------------------------ */

/** 着墨区域矩形：src 记录来源图元 id（合并只在同来源间进行，来源始终可核） */
export interface InkRect extends Rect {
  src: string;
}

function subtractRect(rects: InkRect[], cut: Rect): InkRect[] {
  const out: InkRect[] = [];
  for (const r of rects) {
    const ix = Math.max(r.x, cut.x);
    const iy = Math.max(r.y, cut.y);
    const ix2 = Math.min(r.x + r.w, cut.x + cut.w);
    const iy2 = Math.min(r.y + r.h, cut.y + cut.h);
    if (ix >= ix2 || iy >= iy2) {
      out.push(r);
      continue;
    }
    // 左条（全高）与右条（全高）
    if (ix > r.x) out.push({ x: r.x, y: r.y, w: ix - r.x, h: r.h, src: r.src });
    if (ix2 < r.x + r.w) {
      out.push({ x: ix2, y: r.y, w: r.x + r.w - ix2, h: r.h, src: r.src });
    }
    // 上条与下条（交集宽）
    if (iy > r.y) out.push({ x: ix, y: r.y, w: ix2 - ix, h: iy - r.y, src: r.src });
    if (iy2 < r.y + r.h) {
      out.push({ x: ix, y: iy2, w: ix2 - ix, h: r.y + r.h - iy2, src: r.src });
    }
  }
  return out;
}

/** 单趟合并：同来源、同截面且首尾相接的矩形并成一个（区域互不相交，故只会相邻） */
function mergePass(rects: InkRect[], dir: 'v' | 'h'): InkRect[] {
  const groups = new Map<string, InkRect[]>();
  for (const r of rects) {
    const key = dir === 'v' ? `${r.src}|${r.x}|${r.w}` : `${r.src}|${r.y}|${r.h}`;
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const out: InkRect[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => (dir === 'v' ? a.y - b.y : a.x - b.x));
    let acc = group[0];
    for (let i = 1; i < group.length; i += 1) {
      const r = group[i];
      if (dir === 'v' && r.y === acc.y + acc.h) {
        acc = { ...acc, h: acc.h + r.h };
      } else if (dir === 'h' && r.x === acc.x + acc.w) {
        acc = { ...acc, w: acc.w + r.w };
      } else {
        out.push(acc);
        acc = r;
      }
    }
    out.push(acc);
  }
  return out;
}

/** 纵横两趟合并到不动点（通常两轮即收敛；上限 32 轮兜底） */
function normalizeRects(rects: InkRect[]): InkRect[] {
  let current = rects;
  for (let iter = 0; iter < 32; iter += 1) {
    const before = current.length;
    current = mergePass(current, 'v');
    current = mergePass(current, 'h');
    if (current.length === before) break;
  }
  return current;
}

function addRect(rects: InkRect[], rect: InkRect): InkRect[] {
  // 先减去新矩形保持互不相交，再并入并做切分后的合并
  return normalizeRects([...subtractRect(rects, rect), rect]);
}

/** 区域引擎：按图元栈顺序增量应用挖空/叠印，维护每墨互不相交的区域表 */
export class RegionEngine {
  readonly plates: Record<InkName, InkRect[]> = { C: [], M: [] };

  constructor(
    readonly gridW: number,
    readonly gridH: number,
  ) {}

  apply(prim: SpotPrimitive): void {
    const r = clipPrimitive(prim, this.gridW, this.gridH);
    if (prim.mode === 'knockout') {
      // 挖空：先清覆盖区各墨（减法只切分，不会产生可合并对，无需合并）
      for (const ink of INK_NAMES) {
        this.plates[ink] = subtractRect(this.plates[ink], r);
      }
    }
    // 再涂本色（叠印跳过清墨，直接并集）
    this.plates[prim.ink] = addRect(this.plates[prim.ink], { ...r, src: prim.id });
  }

  regionCount(): number {
    return INK_NAMES.reduce((n, ink) => n + this.plates[ink].length, 0);
  }
}

/** 一套分版结果（区域表示） */
export interface Separations {
  gridW: number;
  gridH: number;
  plates: Record<InkName, InkRect[]>;
  /** 全部墨版的区域总数：区域表示的实际工作量 */
  regionCount: number;
}

/** 从图元栈重算整套分版。调换次序、改属性后旧墨版一律由这里重算。 */
export function computeSeparations(
  gridW: number,
  gridH: number,
  primitives: SpotPrimitive[],
): Separations {
  const engine = new RegionEngine(gridW, gridH);
  for (const prim of primitives) engine.apply(prim);
  return {
    gridW,
    gridH,
    plates: { C: [...engine.plates.C], M: [...engine.plates.M] },
    regionCount: engine.regionCount(),
  };
}

/* ------------------------------------------------------------------ */
/* 表示二：逐格颜色位                                                   */
/* ------------------------------------------------------------------ */

export interface CellPlates {
  gridW: number;
  gridH: number;
  /** 每墨一个位图，行主序，值只取 0 或 1（空白格同样占网格） */
  bits: Record<InkName, Uint8Array>;
}

function fillRectBits(bits: Uint8Array, gridW: number, r: Rect, value: 0 | 1): void {
  for (let y = r.y; y < r.y + r.h; y += 1) {
    const row = y * gridW;
    bits.fill(value, row + r.x, row + r.x + r.w);
  }
}

/** 逐格引擎：覆盖/并集直接写位图 */
export class CellEngine {
  readonly bits: Record<InkName, Uint8Array>;

  constructor(
    readonly gridW: number,
    readonly gridH: number,
  ) {
    this.bits = {
      C: new Uint8Array(gridW * gridH),
      M: new Uint8Array(gridW * gridH),
    };
  }

  apply(prim: SpotPrimitive): void {
    const r = clipPrimitive(prim, this.gridW, this.gridH);
    if (prim.mode === 'knockout') {
      for (const ink of INK_NAMES) fillRectBits(this.bits[ink], this.gridW, r, 0);
    }
    fillRectBits(this.bits[prim.ink], this.gridW, r, 1);
  }

  inkedCells(): number {
    let n = 0;
    for (const ink of INK_NAMES) {
      for (const v of this.bits[ink]) n += v;
    }
    return n;
  }
}

export function computeCellPlates(
  gridW: number,
  gridH: number,
  primitives: SpotPrimitive[],
): CellPlates {
  const engine = new CellEngine(gridW, gridH);
  for (const prim of primitives) engine.apply(prim);
  return { gridW, gridH, bits: engine.bits };
}

/** 区域表示 → 逐格表示（输出轮廓前的栅格化） */
export function rasterizeSeparations(sep: Separations): CellPlates {
  const plates: CellPlates = {
    gridW: sep.gridW,
    gridH: sep.gridH,
    bits: {
      C: new Uint8Array(sep.gridW * sep.gridH),
      M: new Uint8Array(sep.gridW * sep.gridH),
    },
  };
  for (const ink of INK_NAMES) {
    for (const r of sep.plates[ink]) fillRectBits(plates.bits[ink], sep.gridW, r, 1);
  }
  return plates;
}

export type InkBits = Record<InkName, 0 | 1>;

export function inkBitsAt(plates: CellPlates, x: number, y: number): InkBits {
  const i = y * plates.gridW + x;
  return {
    C: (plates.bits.C[i] ?? 0) as 0 | 1,
    M: (plates.bits.M[i] ?? 0) as 0 | 1,
  };
}

export function countInked(plates: CellPlates): Record<InkName, number> {
  const counts = { C: 0, M: 0 };
  for (const ink of INK_NAMES) {
    let n = 0;
    for (const v of plates.bits[ink]) n += v;
    counts[ink] = n;
  }
  return counts;
}

export function cellPlatesEqual(a: CellPlates, b: CellPlates): boolean {
  if (a.gridW !== b.gridW || a.gridH !== b.gridH) return false;
  for (const ink of INK_NAMES) {
    const x = a.bits[ink];
    const y = b.bits[ink];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i += 1) {
      if (x[i] !== y[i]) return false;
    }
  }
  return true;
}

/** 组合伪彩：仅用于屏幕分版示意，不是色彩管理 */
export function pseudoColorOf(bits: InkBits): string {
  if (bits.C === 1 && bits.M === 1) return PSEUDO_BOTH;
  if (bits.C === 1) return INK_DEFS.C.pseudo;
  if (bits.M === 1) return INK_DEFS.M.pseudo;
  return PAPER_COLOR;
}

/* ------------------------------------------------------------------ */
/* 图元命中与顺序解释                                                   */
/* ------------------------------------------------------------------ */

export interface HitEntry {
  prim: SpotPrimitive;
  clipped: Rect;
}

/** 命中测试：格 (x,y) 被哪些图元覆盖，返回自顶向下（顶层在前） */
export function hitTest(
  primitives: SpotPrimitive[],
  gridW: number,
  gridH: number,
  x: number,
  y: number,
): HitEntry[] {
  const entries: HitEntry[] = [];
  for (const prim of primitives) {
    const r = clipPrimitive(prim, gridW, gridH);
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) {
      entries.push({ prim, clipped: r });
    }
  }
  return entries.reverse();
}

export interface ExplainStep {
  prim: SpotPrimitive;
  clipped: Rect;
  /** 该图元作用后此格的墨位 */
  bitsAfter: InkBits;
  action: string;
}

export interface CellExplanation {
  x: number;
  y: number;
  /** 自底向顶，只含覆盖此格的图元 */
  steps: ExplainStep[];
  finalBits: InkBits;
  /** 该格每墨的来源图元 id（无墨为 null） */
  sources: Record<InkName, string | null>;
}

/** 顺序解释：按图元栈自底向顶重演此格的墨位变化 */
export function explainCell(
  primitives: SpotPrimitive[],
  gridW: number,
  gridH: number,
  x: number,
  y: number,
): CellExplanation {
  let bits: InkBits = { C: 0, M: 0 };
  const sources: Record<InkName, string | null> = { C: null, M: null };
  const steps: ExplainStep[] = [];
  for (const prim of primitives) {
    const r = clipPrimitive(prim, gridW, gridH);
    const covers = x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
    if (!covers) continue;
    if (prim.mode === 'knockout') {
      bits = { C: 0, M: 0 };
      sources.C = null;
      sources.M = null;
      bits[prim.ink] = 1;
      sources[prim.ink] = prim.id;
      steps.push({
        prim,
        clipped: r,
        bitsAfter: { ...bits },
        action: `挖空：清掉覆盖区各墨，再涂 ${prim.ink}`,
      });
    } else {
      bits = { ...bits, [prim.ink]: 1 };
      sources[prim.ink] = prim.id;
      steps.push({
        prim,
        clipped: r,
        bitsAfter: { ...bits },
        action: `叠印：保留下层，加 ${prim.ink}`,
      });
    }
  }
  return { x, y, steps, finalBits: bits, sources };
}

/* ------------------------------------------------------------------ */
/* 题面 4×4 标准算例                                                    */
/* ------------------------------------------------------------------ */

/**
 * 4×4 页满铺 C（挖空），再在 (1,1) 画 2×2 的 M：
 * - M 挖空 → C 12 格、M 4 格；M 叠印 → C 16 格、M 4 格；
 * - 调换次序后满版挖空 C 会清掉 M → C 16 格、M 0 格。
 */
export function workedExamplePrimitives(
  mMode: SpotMode,
  ids: [string, string],
): SpotPrimitive[] {
  return [
    { id: ids[0], ink: 'C', mode: 'knockout', x: 0, y: 0, w: 4, h: 4 },
    { id: ids[1], ink: 'M', mode: mMode, x: 1, y: 1, w: 2, h: 2 },
  ];
}
