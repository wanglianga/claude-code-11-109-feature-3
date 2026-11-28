import { useEffect, useMemo, useRef, useState } from 'react';
import { locatePageOnSheets } from '../domain/imposition';
import {
  INK_DEFS,
  INK_NAMES,
  MODE_LABELS,
  SpotError,
  computeSeparations,
  countInked,
  explainCell,
  hitTest,
  pseudoColorOf,
  rasterizeSeparations,
  spotPlateStatus,
  type InkName,
  type SpotDraft,
  type SpotMode,
  type SpotPrimitive,
  type SpotPlateStatus,
} from '../domain/spot';
import { parsePlateSvg, plateToSvg, verifyPlateRoundTrip } from '../domain/spotSvg';
import { useProject } from '../state/ProjectContext';
import { downloadTextFile } from '../utils/svg';

const STATUS_TEXT: Record<SpotPlateStatus, string> = {
  draft: '草稿（墨版未确认）',
  'pending-review': '待重审（图元版本已变，旧墨版需重算核对）',
  confirmed: '已确认（当前图元版本）',
};

type SpotView = 'composite' | InkName;

const VIEW_LABELS: Record<SpotView, string> = {
  composite: '组合伪彩',
  C: '单墨 C 版',
  M: '单墨 M 版',
};

/** 专色校样面板：虚构 C/M 墨分版、命中与顺序解释、版本门控确认、分通道 SVG 往返 */
export function SpotPanel() {
  const { doc, dispatch, spotError, spotHistory } = useProject();
  const [selectedPageId, setSelectedPageId] = useState<string | null>(
    doc.pageOrder[0] ?? null,
  );
  const [view, setView] = useState<SpotView>('composite');
  const [activePrimId, setActivePrimId] = useState<string | null>(null);
  const [hitCell, setHitCell] = useState<{ x: number; y: number } | null>(null);
  const [gridDraft, setGridDraft] = useState<{ w: string; h: string } | null>(null);
  const [newDraft, setNewDraft] = useState<SpotDraft>({
    ink: 'C',
    mode: 'knockout',
    x: 0,
    y: 0,
    w: 2,
    h: 2,
  });
  const [roundTripNote, setRoundTripNote] = useState<string | null>(null);
  const [roundTripOk, setRoundTripOk] = useState<boolean>(true);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 源页被删除后回退到当前正文第一页
  const pageId =
    selectedPageId && doc.pageOrder.includes(selectedPageId)
      ? selectedPageId
      : (doc.pageOrder[0] ?? null);

  const proof = pageId ? (doc.spotProofs[pageId] ?? null) : null;

  // 换源页：确保该页存在专色校样（不改动其它页的任何版本）
  useEffect(() => {
    if (pageId && !doc.spotProofs[pageId]) {
      dispatch({ type: 'spotEnsure', pageId });
    }
  }, [pageId, doc.spotProofs, dispatch]);

  const separations = useMemo(
    () => (proof ? computeSeparations(proof.gridW, proof.gridH, proof.primitives) : null),
    [proof],
  );
  const cellPlates = useMemo(
    () => (separations ? rasterizeSeparations(separations) : null),
    [separations],
  );
  const counts = useMemo(() => (cellPlates ? countInked(cellPlates) : null), [cellPlates]);

  const position = useMemo(
    () => (doc.plan && pageId ? locatePageOnSheets(doc.plan.signatures, pageId) : null),
    [doc.plan, pageId],
  );

  const pagesById = useMemo(
    () => new Map(doc.pages.map((p) => [p.id, p])),
    [doc.pages],
  );

  const history = pageId ? spotHistory[pageId] : undefined;
  const status = proof ? spotPlateStatus(proof) : 'draft';

  /* ---------------- 组合伪彩单元格（逐格表示的屏幕呈现） ---------------- */
  const compositeCells = useMemo(() => {
    if (!proof || !cellPlates || view !== 'composite') return [];
    const cells: Array<{ x: number; y: number; color: string }> = [];
    for (let y = 0; y < proof.gridH; y += 1) {
      for (let x = 0; x < proof.gridW; x += 1) {
        const i = y * proof.gridW + x;
        const bits = {
          C: (cellPlates.bits.C[i] ?? 0) as 0 | 1,
          M: (cellPlates.bits.M[i] ?? 0) as 0 | 1,
        };
        if (bits.C === 1 || bits.M === 1) {
          cells.push({ x, y, color: pseudoColorOf(bits) });
        }
      }
    }
    return cells;
  }, [proof, cellPlates, view]);

  const hitEntries = useMemo(
    () =>
      proof && hitCell
        ? hitTest(proof.primitives, proof.gridW, proof.gridH, hitCell.x, hitCell.y)
        : [],
    [proof, hitCell],
  );
  const explanation = useMemo(
    () =>
      proof && hitCell
        ? explainCell(proof.primitives, proof.gridW, proof.gridH, hitCell.x, hitCell.y)
        : null,
    [proof, hitCell],
  );

  /* ---------------- 快速拖动：移动中只改本地预览，落点一次提交 ---------------- */
  const svgRef = useRef<SVGSVGElement>(null);
  const dragStart = useRef<{ clientX: number; clientY: number; x: number; y: number } | null>(
    null,
  );
  const [dragPos, setDragPos] = useState<{ primId: string; x: number; y: number } | null>(
    null,
  );

  const cellFromClient = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg || !proof) return null;
    const rect = svg.getBoundingClientRect();
    const x = Math.floor(((clientX - rect.left) / rect.width) * proof.gridW);
    const y = Math.floor(((clientY - rect.top) / rect.height) * proof.gridH);
    return { x, y };
  };

  useEffect(() => {
    if (!dragPos) return undefined;
    const onMove = (e: PointerEvent) => {
      const svg = svgRef.current;
      const start = dragStart.current;
      if (!svg || !start || !proof) return;
      const rect = svg.getBoundingClientRect();
      const dx = Math.round(((e.clientX - start.clientX) / rect.width) * proof.gridW);
      const dy = Math.round(((e.clientY - start.clientY) / rect.height) * proof.gridH);
      setDragPos((cur) =>
        cur ? { ...cur, x: start.x + dx, y: start.y + dy } : cur,
      );
    };
    const onUp = () => {
      // 落点提交：一次快拖只产生一个图元版本
      if (pageId && dragPos) {
        dispatch({ type: 'spotMove', pageId, primId: dragPos.primId, x: dragPos.x, y: dragPos.y });
      }
      dragStart.current = null;
      setDragPos(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragPos, dispatch, pageId, proof]);

  if (doc.pageOrder.length === 0) {
    return (
      <section className="panel spot-panel" aria-label="专色校样">
        <h2>专色校样（虚构 C/M 墨）</h2>
        <p className="panel__hint">正文还没有任何页，请先在左侧新增页。</p>
      </section>
    );
  }

  const activePrim = proof?.primitives.find((p) => p.id === activePrimId) ?? null;

  const exportChannel = (ink: InkName) => {
    if (!proof || !separations) return;
    const svg = plateToSvg(ink, separations.plates[ink], proof.gridW, proof.gridH);
    const pageTitle = pagesById.get(proof.pageId)?.title ?? proof.pageId;
    downloadTextFile(`${pageTitle}_${ink}版.spot.svg`, svg, 'image/svg+xml');
  };

  const onReadBack = async (file: File) => {
    if (!proof || !separations) return;
    try {
      const text = await file.text();
      const parsed = parsePlateSvg(text);
      const result = verifyPlateRoundTrip(separations, parsed.ink, text);
      setRoundTripOk(result.ok);
      setRoundTripNote(result.message);
    } catch (err) {
      setRoundTripOk(false);
      setRoundTripNote(
        err instanceof SpotError || err instanceof Error ? err.message : String(err),
      );
    }
  };

  const primLabel = (prim: SpotPrimitive, index: number) =>
    `#${index + 1} ${prim.ink} ${MODE_LABELS[prim.mode]} (${prim.x},${prim.y}) ${prim.w}×${prim.h}`;

  return (
    <section className="panel spot-panel" aria-label="专色校样">
      <header className="panel__header">
        <h2>专色校样（虚构 C/M 墨 · 伪彩示意，非色彩管理）</h2>
        <span className={`status-tag status-tag--${status}`}>{STATUS_TEXT[status]}</span>
      </header>

      <p className="panel__hint">
        图元为整数网格不透明矩形（左闭右开、上闭下开，超页裁去），每格每墨只取 0 或 1。
        挖空先清覆盖区各墨再涂本色；叠印保留下层添本色。数组末尾为图元栈顶层。
      </p>

      {spotError && (
        <div className="confirm-error" role="alert">
          {spotError}
        </div>
      )}

      {/* 源页与拼版定位 */}
      <div className="spot-source-row">
        <label className="field">
          源页（换源页不改变任何页的图元版本）
          <select
            className="input"
            value={pageId ?? ''}
            onChange={(e) => {
              setSelectedPageId(e.target.value);
              setHitCell(null);
              setActivePrimId(null);
              setGridDraft(null);
            }}
          >
            {doc.pageOrder.map((id, i) => (
              <option key={id} value={id}>
                #{i + 1} {pagesById.get(id)?.title ?? id}
              </option>
            ))}
          </select>
        </label>
        {position ? (
          <span className="spot-position" role="status">
            当前拼版位置：第 {position.signatureIndex + 1} 帖 · 第 {position.sheetIndex + 1}{' '}
            张纸 · {position.side === 'front' ? '正面' : '背面'} ·{' '}
            {position.position === 'left' ? '左' : '右'}页位（局部页号 {position.slot}）
          </span>
        ) : (
          <span className="spot-position spot-position--missing">该页尚未进入当前拼版计划</span>
        )}
      </div>

      {proof && separations && counts && (
        <>
          {/* 网格与算例预设 */}
          <div className="spot-grid-row">
            <span>
              网格 {proof.gridW}×{proof.gridH}
            </span>
            <input
              className="input spot-num"
              type="number"
              min={1}
              value={gridDraft?.w ?? String(proof.gridW)}
              aria-label="网格宽"
              onChange={(e) => setGridDraft({ w: e.target.value, h: gridDraft?.h ?? String(proof.gridH) })}
            />
            ×
            <input
              className="input spot-num"
              type="number"
              min={1}
              value={gridDraft?.h ?? String(proof.gridH)}
              aria-label="网格高"
              onChange={(e) => setGridDraft({ w: gridDraft?.w ?? String(proof.gridW), h: e.target.value })}
            />
            <button
              type="button"
              className="btn btn--small"
              onClick={() => {
                dispatch({
                  type: 'spotResizeGrid',
                  pageId: proof.pageId,
                  gridW: Number(gridDraft?.w ?? proof.gridW),
                  gridH: Number(gridDraft?.h ?? proof.gridH),
                });
                setGridDraft(null);
              }}
            >
              应用网格
            </button>
            <button
              type="button"
              className="btn btn--small"
              onClick={() => dispatch({ type: 'spotLoadExample', pageId: proof.pageId, mode: 'knockout' })}
            >
              载入 4×4 挖空算例
            </button>
            <button
              type="button"
              className="btn btn--small"
              onClick={() => dispatch({ type: 'spotLoadExample', pageId: proof.pageId, mode: 'overprint' })}
            >
              载入 4×4 叠印算例
            </button>
            <span className="spot-rep-note">
              区域表示：{separations.regionCount} 个区域 · 逐格表示：C {counts.C.toLocaleString()}{' '}
              格、M {counts.M.toLocaleString()} 格
            </span>
          </div>

          <div className="spot-main">
            {/* 图元列表 */}
            <div className="spot-prims">
              <h3>图元栈（顶层在上）</h3>
              <ol className="spot-prim-list">
                {[...proof.primitives].reverse().map((prim) => {
                  const index = proof.primitives.indexOf(prim);
                  const isTop = index === proof.primitives.length - 1;
                  return (
                    <li
                      key={prim.id}
                      className={
                        'spot-prim' + (activePrimId === prim.id ? ' spot-prim--active' : '')
                      }
                      onClick={() => setActivePrimId(prim.id)}
                    >
                      <div className="spot-prim__head">
                        <strong>
                          #{index + 1}
                          {isTop ? '（顶层）' : ''}
                        </strong>
                        <select
                          className="input"
                          value={prim.ink}
                          aria-label="色名"
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            dispatch({
                              type: 'spotUpdate',
                              pageId: proof.pageId,
                              primId: prim.id,
                              patch: { ink: e.target.value },
                            })
                          }
                        >
                          {INK_NAMES.map((ink) => (
                            <option key={ink} value={ink}>
                              {INK_DEFS[ink].label}
                            </option>
                          ))}
                        </select>
                        <select
                          className="input"
                          value={prim.mode}
                          aria-label="属性"
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            dispatch({
                              type: 'spotUpdate',
                              pageId: proof.pageId,
                              primId: prim.id,
                              patch: { mode: e.target.value as SpotMode },
                            })
                          }
                        >
                          {(Object.keys(MODE_LABELS) as SpotMode[]).map((mode) => (
                            <option key={mode} value={mode}>
                              {MODE_LABELS[mode]}
                            </option>
                          ))}
                        </select>
                        <span className="spot-prim__btns">
                          <button
                            type="button"
                            className="btn btn--small"
                            title="向顶层移"
                            onClick={(e) => {
                              e.stopPropagation();
                              dispatch({ type: 'spotReorder', pageId: proof.pageId, primId: prim.id, dir: 'up' });
                            }}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="btn btn--small"
                            title="向底层移"
                            onClick={(e) => {
                              e.stopPropagation();
                              dispatch({ type: 'spotReorder', pageId: proof.pageId, primId: prim.id, dir: 'down' });
                            }}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="btn btn--small btn--danger"
                            onClick={(e) => {
                              e.stopPropagation();
                              dispatch({ type: 'spotDelete', pageId: proof.pageId, primId: prim.id });
                            }}
                          >
                            ✕
                          </button>
                        </span>
                      </div>
                      <div className="spot-prim__coords" onClick={(e) => e.stopPropagation()}>
                        {(['x', 'y', 'w', 'h'] as const).map((key) => (
                          <label key={key}>
                            {{ x: 'x', y: 'y', w: '宽', h: '高' }[key]}
                            <input
                              className="input spot-num"
                              type="number"
                              value={prim[key]}
                              onChange={(e) =>
                                dispatch({
                                  type: 'spotUpdate',
                                  pageId: proof.pageId,
                                  primId: prim.id,
                                  patch: { [key]: Number(e.target.value) },
                                })
                              }
                            />
                          </label>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ol>

              {/* 新增图元 */}
              <div className="spot-add-row">
                <select
                  className="input"
                  value={newDraft.ink}
                  aria-label="新图元色名"
                  onChange={(e) => setNewDraft({ ...newDraft, ink: e.target.value })}
                >
                  {INK_NAMES.map((ink) => (
                    <option key={ink} value={ink}>
                      {INK_DEFS[ink].label}
                    </option>
                  ))}
                </select>
                <select
                  className="input"
                  value={newDraft.mode}
                  aria-label="新图元属性"
                  onChange={(e) => setNewDraft({ ...newDraft, mode: e.target.value })}
                >
                  {(Object.keys(MODE_LABELS) as SpotMode[]).map((mode) => (
                    <option key={mode} value={mode}>
                      {MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
                {(['x', 'y', 'w', 'h'] as const).map((key) => (
                  <input
                    key={key}
                    className="input spot-num"
                    type="number"
                    value={newDraft[key]}
                    aria-label={`新图元 ${key}`}
                    onChange={(e) => setNewDraft({ ...newDraft, [key]: Number(e.target.value) })}
                  />
                ))}
                <button
                  type="button"
                  className="btn btn--small btn--primary"
                  onClick={() => dispatch({ type: 'spotAdd', pageId: proof.pageId, draft: newDraft })}
                >
                  添加图元
                </button>
              </div>
            </div>

            {/* 分版视图 */}
            <div className="spot-view">
              <div className="btn-row" role="tablist">
                {(Object.keys(VIEW_LABELS) as SpotView[]).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="tab"
                    aria-selected={view === v}
                    className={'btn btn--small' + (view === v ? ' btn--primary' : '')}
                    onClick={() => setView(v)}
                  >
                    {VIEW_LABELS[v]}
                  </button>
                ))}
              </div>
              <svg
                ref={svgRef}
                className="spot-svg"
                viewBox={`0 0 ${proof.gridW} ${proof.gridH}`}
                onClick={(e) => {
                  const cell = cellFromClient(e.clientX, e.clientY);
                  if (
                    cell &&
                    cell.x >= 0 &&
                    cell.x < proof.gridW &&
                    cell.y >= 0 &&
                    cell.y < proof.gridH
                  ) {
                    setHitCell(cell);
                  }
                }}
              >
                <defs>
                  <pattern
                    id="spot-grid-lines"
                    width="1"
                    height="1"
                    patternUnits="userSpaceOnUse"
                  >
                    <path
                      d="M 1 0 L 0 0 0 1"
                      fill="none"
                      stroke="#cbd5e1"
                      strokeWidth="0.03"
                    />
                  </pattern>
                </defs>
                <rect x={0} y={0} width={proof.gridW} height={proof.gridH} fill="#ffffff" />
                {view === 'composite' &&
                  compositeCells.map((c) => (
                    <rect key={`${c.x}-${c.y}`} x={c.x} y={c.y} width={1} height={1} fill={c.color} />
                  ))}
                {view !== 'composite' &&
                  separations.plates[view].map((r, i) => (
                    <rect
                      key={i}
                      x={r.x}
                      y={r.y}
                      width={r.w}
                      height={r.h}
                      fill={INK_DEFS[view].pseudo}
                    />
                  ))}
                <rect
                  x={0}
                  y={0}
                  width={proof.gridW}
                  height={proof.gridH}
                  fill="url(#spot-grid-lines)"
                />
                {activePrim &&
                  (() => {
                    const preview =
                      dragPos && dragPos.primId === activePrim.id
                        ? { x: dragPos.x, y: dragPos.y }
                        : { x: activePrim.x, y: activePrim.y };
                    return (
                      <rect
                        x={preview.x}
                        y={preview.y}
                        width={activePrim.w}
                        height={activePrim.h}
                        fill="none"
                        stroke="#b91c1c"
                        strokeWidth="0.08"
                        strokeDasharray="0.3 0.2"
                        className="spot-active-outline"
                        onPointerDown={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          dragStart.current = {
                            clientX: e.clientX,
                            clientY: e.clientY,
                            x: activePrim.x,
                            y: activePrim.y,
                          };
                          setDragPos({ primId: activePrim.id, x: activePrim.x, y: activePrim.y });
                        }}
                      />
                    );
                  })()}
                {hitCell && (
                  <rect
                    x={hitCell.x}
                    y={hitCell.y}
                    width={1}
                    height={1}
                    fill="none"
                    stroke="#1d4ed8"
                    strokeWidth="0.1"
                  />
                )}
              </svg>
              <p className="panel__hint">
                点击视图查看某格的命中图元与顺序解释；选中列表中的图元后可直接在图上拖动（落点一次提交）。
              </p>

              {/* 命中与顺序解释 */}
              {hitCell && explanation && (
                <div className="spot-hit" role="status">
                  <h3>
                    格 ({hitCell.x},{hitCell.y}) 命中 {hitEntries.length} 个图元（自顶向下）
                  </h3>
                  {hitEntries.length === 0 ? (
                    <p className="panel__hint">此格无任何图元覆盖，保持纸色。</p>
                  ) : (
                    <ol className="spot-hit-list">
                      {hitEntries.map(({ prim }) => {
                        const idx = proof.primitives.indexOf(prim);
                        return (
                          <li key={prim.id}>
                            {primLabel(prim, idx)}
                            <code className="page-card__id">{prim.id}</code>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  <h3>顺序解释（自底向顶重演）</h3>
                  {explanation.steps.length === 0 ? (
                    <p className="panel__hint">无覆盖图元，墨位保持 (C0 M0)。</p>
                  ) : (
                    <ol className="spot-hit-list">
                      {explanation.steps.map((step, i) => (
                        <li key={i}>
                          {step.action} → 墨位 (C{step.bitsAfter.C} M{step.bitsAfter.M})
                        </li>
                      ))}
                    </ol>
                  )}
                  <p>
                    最终墨位：<strong>C{explanation.finalBits.C} M{explanation.finalBits.M}</strong>
                    {'　'}来源：C 墨 ← {explanation.sources.C ?? '无'}；M 墨 ←{' '}
                    {explanation.sources.M ?? '无'}
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* 版本与确认 */}
          <div className="spot-version-row">
            <span>
              图元版本 <strong>v{proof.version}</strong> · 已核对{' '}
              {proof.reviewedVersion !== null ? `v${proof.reviewedVersion}` : '—'} · 已确认{' '}
              {proof.confirmedVersion !== null ? `v${proof.confirmedVersion}` : '—'}
            </span>
            <span className="btn-row">
              <button
                type="button"
                className="btn btn--small"
                disabled={!history || history.undo.length === 0}
                onClick={() => dispatch({ type: 'spotUndo', pageId: proof.pageId })}
              >
                撤销（{history?.undo.length ?? 0}）
              </button>
              <button
                type="button"
                className="btn btn--small"
                disabled={!history || history.redo.length === 0}
                onClick={() => dispatch({ type: 'spotRedo', pageId: proof.pageId })}
              >
                重做（{history?.redo.length ?? 0}）
              </button>
              <button
                type="button"
                className="btn btn--small"
                disabled={proof.reviewedVersion === proof.version}
                onClick={() => dispatch({ type: 'spotReview', pageId: proof.pageId })}
              >
                核对此版
              </button>
              <button
                type="button"
                className="btn btn--small btn--primary"
                disabled={
                  proof.reviewedVersion !== proof.version ||
                  proof.confirmedVersion === proof.version
                }
                onClick={() => dispatch({ type: 'spotConfirm', pageId: proof.pageId })}
                title="只可确认当前核对过的同一图元版本"
              >
                确认墨版
              </button>
            </span>
          </div>
          {proof.lastConfirmed && (
            <p className="stale-banner" role="alert">
              本工程重开前曾确认 v{proof.lastConfirmed.version}（
              {new Date(proof.lastConfirmed.at).toLocaleString()}）；重开后墨版一律待重审，
              请重新核对当前版本后再确认。
            </p>
          )}

          {/* 分通道导出与读回校验 */}
          <div className="spot-export-row">
            <span className="btn-row">
              {INK_NAMES.map((ink) => (
                <button
                  key={ink}
                  type="button"
                  className="btn btn--small"
                  onClick={() => exportChannel(ink)}
                >
                  导出 {ink} 版 SVG
                </button>
              ))}
              <button
                type="button"
                className="btn btn--small"
                onClick={() => fileInputRef.current?.click()}
              >
                读回 SVG 逐格校验
              </button>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".svg,image/svg+xml"
              hidden
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (file) await onReadBack(file);
                e.target.value = '';
              }}
            />
            {roundTripNote && (
              <span className={roundTripOk ? 'spot-roundtrip-ok' : 'spot-roundtrip-bad'} role="status">
                {roundTripNote}
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
