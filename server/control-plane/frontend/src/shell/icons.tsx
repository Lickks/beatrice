import type { ReactElement } from "react";

// 内联线性图标：24 视框、1.8 描边、圆端、无填充。颜色跟随 currentColor。
export type IconName =
  | "overview"
  | "operators"
  | "teams"
  | "nodes"
  | "upgrades"
  | "models"
  | "model-groups"
  | "quotas"
  | "usage"
  | "compliance"
  | "logs"
  | "releases"
  | "settings"
  | "search"
  | "theme"
  | "logout";

const PATHS: Record<IconName, ReactElement> = {
  // 四宫格
  overview: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" />
      <rect x="13.5" y="3.5" width="7" height="7" />
      <rect x="3.5" y="13.5" width="7" height="7" />
      <rect x="13.5" y="13.5" width="7" height="7" />
    </>
  ),
  // 单人
  operators: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 21c0-4 3.4-7 7.5-7s7.5 3 7.5 7" />
    </>
  ),
  // 双人
  teams: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6" />
      <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8" />
      <path d="M18.5 14.2c2 .9 3 2.7 3 5.3" />
    </>
  ),
  // 机架两层 + 指示点
  nodes: (
    <>
      <rect x="3" y="4" width="18" height="6.5" rx="1" />
      <rect x="3" y="13.5" width="18" height="6.5" rx="1" />
      <path d="M7 7.25h.01" />
      <path d="M7 16.75h.01" />
    </>
  ),
  // 向上箭头落在底线上
  upgrades: (
    <>
      <path d="M12 19V5.5" />
      <path d="M6.5 11L12 5.5 17.5 11" />
      <path d="M4.5 21h15" />
    </>
  ),
  // 立方体
  models: (
    <>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M12 12l8-4.5" />
      <path d="M12 12L4 7.5" />
      <path d="M12 12v9" />
    </>
  ),
  // 叠层
  "model-groups": (
    <>
      <path d="M12 3.5l8.5 4.75L12 13 3.5 8.25z" />
      <path d="M3.5 12.5L12 17.25l8.5-4.75" />
      <path d="M3.5 16.75L12 21.5l8.5-4.75" />
    </>
  ),
  // 仪表
  quotas: (
    <>
      <path d="M3.5 16a8.5 8.5 0 0 1 17 0" />
      <path d="M12 16l3.5-4" />
      <path d="M12 16h.01" />
    </>
  ),
  // 柱状
  usage: (
    <>
      <path d="M4 20.5h16" />
      <path d="M7.5 16.5v-4" />
      <path d="M12 16.5V7" />
      <path d="M16.5 16.5v-7" />
    </>
  ),
  // 盾 + 勾
  compliance: (
    <>
      <path d="M12 3l7.5 2.8v5.7c0 4.5-3.2 8-7.5 9.5-4.3-1.5-7.5-5-7.5-9.5V5.8z" />
      <path d="M9 12l2.2 2.2L15.2 10" />
    </>
  ),
  // 文档 + 行
  logs: (
    <>
      <path d="M6 3h8.5L19 7.5V21H6z" />
      <path d="M9.5 12h6" />
      <path d="M9.5 16h6" />
      <path d="M9.5 8h2.5" />
    </>
  ),
  // 上传到盒子
  releases: (
    <>
      <path d="M12 15V4" />
      <path d="M7.5 8.5L12 4l4.5 4.5" />
      <path d="M4 14v5.5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V14" />
    </>
  ),
  // 滑杆
  settings: (
    <>
      <path d="M4 7h9" />
      <path d="M17 7h3" />
      <path d="M4 17h3" />
      <path d="M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  // 放大镜
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20 20l-4.2-4.2" />
    </>
  ),
  // 半圆（明暗）
  theme: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" />
    </>
  ),
  // 门 + 出去的箭头
  logout: (
    <>
      <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" />
      <path d="M10 16l-4-4 4-4" />
      <path d="M6 12h9" />
    </>
  ),
};

/** 16px 线性图标，颜色跟随 currentColor。装饰性图标，名字由所在按钮提供。 */
export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className="ico"
      viewBox="0 0 24 24"
      width={16}
      height={16}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
