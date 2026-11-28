import 'fake-indexeddb/auto';

// jsdom 未实现 structuredClone 的兜底（Node 18+ 自带，这里仅保险）
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = (value: unknown) => JSON.parse(JSON.stringify(value));
}

// React 18 测试环境标记：组件 effect 中的 dispatch（如专色校样懒建）应纳入 act 追踪
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
