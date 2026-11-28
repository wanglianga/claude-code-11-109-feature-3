// 分通道 SVG 导出与读回：每个墨版导出一个独立 SVG，矩形即着墨区域轮廓；
// 读回时按原网格逐格栅格化，必须与当前分版逐格相同。
// 解析器不依赖 DOM（正则提取），浏览器、jsdom 与 Node 基准脚本均可运行。

import {
  INK_DEFS,
  INK_NAMES,
  SpotError,
  clipRect,
  isInkName,
  rasterizeSeparations,
  type CellPlates,
  type InkName,
  type InkRect,
  type Rect,
  type Separations,
} from './spot';

export const SPOT_SVG_FORMAT = 'spot-plate';

/** 单墨版导出：一个区域一个 <rect>，网格尺寸与色名写入 data 属性 */
export function plateToSvg(
  ink: InkName,
  rects: InkRect[],
  gridW: number,
  gridH: number,
): string {
  const def = INK_DEFS[ink];
  const body = rects
    .map(
      (r) =>
        `  <rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" ` +
        `fill="${def.pseudo}" data-src="${r.src}"/>`,
    )
    .join('\n');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${gridW} ${gridH}" ` +
    `width="${gridW}" height="${gridH}" data-format="${SPOT_SVG_FORMAT}" ` +
    `data-ink="${ink}" data-grid-w="${gridW}" data-grid-h="${gridH}">\n` +
    `  <title>${def.label} 分版（${gridW}×${gridH}，左闭右开整数网格）</title>\n` +
    `${body}\n</svg>\n`
  );
}

export interface ParsedPlateSvg {
  ink: InkName;
  gridW: number;
  gridH: number;
  rects: Rect[];
}

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([\w-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function requireInt(attrs: Record<string, string>, name: string, where: string): number {
  const raw = attrs[name];
  if (raw === undefined || !/^-?\d+$/.test(raw.trim())) {
    throw new SpotError('NON_INTEGER', `${where}缺少整数属性 ${name}（读到「${raw ?? ''}」）`);
  }
  return Number(raw.trim());
}

/**
 * 解析分版 SVG。非法色名、负尺寸、裁空/越界分别抛出分类 SpotError，
 * 绝不把无法识别的内容默认按黑色处理。
 */
export function parsePlateSvg(svgText: string): ParsedPlateSvg {
  const svgMatch = /<svg\b[^>]*>/i.exec(svgText);
  if (!svgMatch) {
    throw new SpotError('BAD_GRID', '文件中没有 <svg> 根元素，不是本工作台导出的分版 SVG');
  }
  const rootAttrs = parseAttrs(svgMatch[0]);
  if (rootAttrs['data-format'] !== SPOT_SVG_FORMAT) {
    throw new SpotError(
      'BAD_GRID',
      '缺少 data-format="spot-plate" 标记，不是本工作台导出的分版 SVG',
    );
  }
  const inkRaw = rootAttrs['data-ink'] ?? '';
  if (!isInkName(inkRaw)) {
    throw new SpotError(
      'BAD_INK',
      `非法色名「${inkRaw}」：分版 SVG 仅支持虚构墨 C、M，不会默认按黑色处理`,
    );
  }
  const gridW = requireInt(rootAttrs, 'data-grid-w', '分版 SVG 根元素');
  const gridH = requireInt(rootAttrs, 'data-grid-h', '分版 SVG 根元素');
  if (gridW < 1 || gridH < 1) {
    throw new SpotError('BAD_GRID', `分版 SVG 网格尺寸必须为正（读到 ${gridW}×${gridH}）`);
  }

  const rects: Rect[] = [];
  const rectRe = /<rect\b[^>]*\/?>/gi;
  let m: RegExpExecArray | null;
  let index = 0;
  while ((m = rectRe.exec(svgText)) !== null) {
    index += 1;
    const attrs = parseAttrs(m[0]);
    const where = `第 ${index} 个 <rect>`;
    const x = requireInt(attrs, 'x', where);
    const y = requireInt(attrs, 'y', where);
    const w = requireInt(attrs, 'width', where);
    const h = requireInt(attrs, 'height', where);
    if (w <= 0 || h <= 0) {
      throw new SpotError(
        'BAD_SIZE',
        `负尺寸/零尺寸不允许：${where} 宽=${w}、高=${h}，必须为正整数`,
      );
    }
    const clipped = clipRect(x, y, w, h, gridW, gridH);
    if (clipped === null) {
      throw new SpotError(
        'CLIPPED_EMPTY',
        `裁空：${where} (${x},${y}) ${w}×${h} 完全在 ${gridW}×${gridH} 网格外`,
      );
    }
    if (
      clipped.x !== x ||
      clipped.y !== y ||
      clipped.w !== w ||
      clipped.h !== h
    ) {
      throw new SpotError(
        'CLIPPED_EMPTY',
        `越界：${where} (${x},${y}) ${w}×${h} 超出 ${gridW}×${gridH} 网格，` +
          '分版 SVG 的矩形应已按页裁剪',
      );
    }
    rects.push({ x, y, w, h });
  }
  return { ink: inkRaw, gridW, gridH, rects };
}

/** 把解析出的矩形栅格化到原网格（逐格表示） */
export function cellsFromParsedPlate(parsed: ParsedPlateSvg): CellPlates {
  const plates: CellPlates = {
    gridW: parsed.gridW,
    gridH: parsed.gridH,
    bits: {
      C: new Uint8Array(parsed.gridW * parsed.gridH),
      M: new Uint8Array(parsed.gridW * parsed.gridH),
    },
  };
  const bits = plates.bits[parsed.ink];
  for (const r of parsed.rects) {
    for (let y = r.y; y < r.y + r.h; y += 1) {
      const row = y * parsed.gridW;
      bits.fill(1, row + r.x, row + r.x + r.w);
    }
  }
  return plates;
}

export interface RoundTripResult {
  ok: boolean;
  ink: InkName;
  /** 逐格比对不一致的格数（ok=true 时为 0） */
  diffCells: number;
  message: string;
}

/**
 * 读回校验：把 SVG 文本按原网格逐格还原，与当前分版的同一墨通道逐格比对。
 */
export function verifyPlateRoundTrip(
  sep: Separations,
  ink: InkName,
  svgText: string,
): RoundTripResult {
  const parsed = parsePlateSvg(svgText);
  if (parsed.ink !== ink) {
    throw new SpotError(
      'BAD_INK',
      `通道不符：当前校验 ${ink} 版，但文件是 ${parsed.ink} 版`,
    );
  }
  if (parsed.gridW !== sep.gridW || parsed.gridH !== sep.gridH) {
    throw new SpotError(
      'BAD_GRID',
      `网格不符：文件为 ${parsed.gridW}×${parsed.gridH}，当前页面为 ${sep.gridW}×${sep.gridH}`,
    );
  }
  const expected = rasterizeSeparations(sep);
  const actual = cellsFromParsedPlate(parsed);
  // 只比对当前通道：读回文件只含单墨，另一通道不可比
  const a = expected.bits[ink];
  const b = actual.bits[ink];
  let diffCells = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) diffCells += 1;
  }
  const ok = diffCells === 0;
  return {
    ok,
    ink,
    diffCells,
    message: ok
      ? `${ink} 版读回逐格相同（${parsed.gridW}×${parsed.gridH} 网格，${parsed.rects.length} 个矩形）`
      : `${ink} 版读回有 ${diffCells} 格与当前分版不一致`,
  };
}

/** 当前分版的全部通道导出（键为色名） */
export function separationsToSvgChannels(sep: Separations): Record<InkName, string> {
  const out = {} as Record<InkName, string>;
  for (const ink of INK_NAMES) {
    out[ink] = plateToSvg(ink, sep.plates[ink], sep.gridW, sep.gridH);
  }
  return out;
}
