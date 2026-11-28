import { AppHeader } from './components/AppHeader';
import { ContentPanel } from './components/ContentPanel';
import { PlanPanel } from './components/PlanPanel';
import { PressPreview } from './components/PressPreview';
import { ProofPanel } from './components/ProofPanel';
import { SpotPanel } from './components/SpotPanel';
import { ProjectProvider } from './state/ProjectContext';

/** 应用主体布局（不含 Provider 与启动遮罩，便于测试注入上下文） */
export function AppLayout() {
  return (
    <div className="app-shell">
      <AppHeader />
      <main className="app-main">
        <div className="app-col app-col--left">
          <ContentPanel />
          <PlanPanel />
        </div>
        <div className="app-col app-col--right">
          <ProofPanel />
          <PressPreview />
        </div>
        <div className="app-row">
          <SpotPanel />
        </div>
      </main>
      <footer className="app-footer">
        装订规则：每帖 8 或 12 页；每 4 个逻辑页一张双面纸；不足部分在整本正文末尾补空白。
        正面左右 P-2k / 1+2k，背面左右 2+2k / P-1-2k（k 从 0 起）。
        专色校样：虚构 C/M 墨，挖空先清覆盖区各墨再涂本色，叠印保留下层添本色；
        墨版确认只绑定核对过的同一图元版本。
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <ProjectProvider>
      <AppLayout />
    </ProjectProvider>
  );
}
