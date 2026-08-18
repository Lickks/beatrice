export default function SettingsPage() {
  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">全局设置</h1>
          <p className="page-desc">Control Plane 范围内的统一配置。</p>
        </div>
      </div>

      <div className="panel">
        <h3>配置管理</h3>
        <p className="muted">
          当前没有可在管理端修改的全局设置。节点运行参数、Claude 凭据、隔离策略和会话进程均由各执行节点独立管理。
        </p>
      </div>
    </div>
  );
}
