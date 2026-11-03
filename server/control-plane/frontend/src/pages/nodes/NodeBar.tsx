// 占用条：条本身不写字，百分比放在条右侧（Meter 的 label 传空串即不显示条内文字）。
import { Meter } from "../../ui";

export function NodeBar({ value, text }: { value: number | null; text: string }) {
  if (value == null) return <span className="muted">不可用</span>;
  return (
    <span className="node-bar">
      <span className="node-bar-track">
        <Meter value={value} label="" />
      </span>
      <span className="node-bar-text">{text}</span>
    </span>
  );
}
