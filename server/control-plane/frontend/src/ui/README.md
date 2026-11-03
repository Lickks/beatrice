# 公用组件（src/ui）

统一从 `src/ui/index.ts` 引入：

```tsx
import { PageHeader, Table, StatusMark, ImpactSheet } from "../../ui";
```

配套的非组件工具放在 `src/` 下：

- `labels.ts`：`enumLabel(value)`，后端枚举 → 中文，没登记的原样显示。
- `errors.ts`：`friendlyError(err)`，错误码 → 中文（spec-A 0.2），其余原样。
- `format.ts`：时间只用两个口径，见下方「时间格式」。另有 `parseTime`、`hhmm`、`fmtPercent`。
- `auth.tsx`：`useAuth()` 拿 `token`；`login` / `logout`；`expired` 为 true 时外壳已显示「登录已失效」。

约定：所有 `Table` / `Modal` 类的操作，**进行中**时关闭被禁用（Esc、点遮罩、关闭按钮都无效）；结果提示用 `useToast()`。

全局样式（`base.css`）已统一，页面直接用原生元素即可：
- `a`：继承文字色，1px 下划线（`--line-strong`），hover 下划线变墨色。表格行内的对象名链接（`.table a`）平时无下划线，hover 才出现。
- `checkbox` / `radio`：墨色（`--cta`）。
- 原生 `select`：和 `.input` 同高 32px、1px 线、4px 圆角，右侧小箭头。

---

## 页头与读数

### PageHeader
两行页头：第一行标题 + 计数 + 右侧操作；第二行读数（通常是 `ReadingLine`，12–13px）。没有读数时只有第一行。读数长了在第二行换行，不挤标题。

| prop | 类型 | 说明 |
|---|---|---|
| `title` | `string` | 页标题（20/600） |
| `count?` | `number \| string` | 标题旁的计数 |
| `readout?` | `ReactNode` | 第二行读数，通常放 `ReadingLine`；不传则只有一行 |
| `actions?` | `ReactNode` | 第一行右侧的主操作 |

```tsx
<PageHeader
  title="账号"
  count={128}
  readout={<ReadingLine items={[{ key: "online", label: "在线", value: "6/7" }]} />}
  actions={<button className="btn btn-primary">新建账号</button>}
/>
```

### ReadingLine
一行可点的读数，项之间用「·」分隔。给了 `onClick` 的项是按钮，否则是文字。

| 项 `ReadingItem` | 说明 |
|---|---|
| `key` | React key |
| `label` | 名称，如「在线」 |
| `value` | 数值，显示为墨色加粗 |
| `tone?` | `"ok" \| "warn" \| "bad" \| "off" \| "busy"`，给值上色 |
| `onClick?` | 点击跳转或筛选 |

```tsx
<ReadingLine
  items={[
    { key: "off", label: "离线", value: 1, tone: "off", onClick: () => setFilter("offline") },
    { key: "disk", label: "磁盘 >75%", value: 2, tone: "warn" },
  ]}
/>
```

---

## 表格

### Table
满宽表格，行高 36px。空 / 加载 / 失败状态在表格体里给一行（`BlockState` + `EmptyState`）。

| prop | 类型 | 说明 |
|---|---|---|
| `columns` | `Column<T>[]` | 列定义，见下 |
| `rows` | `T[] \| undefined` | 数据；`undefined` 视为尚未读到 |
| `rowKey` | `(row) => string` | 行的唯一键 |
| `onRowClick?` | `(row) => void` | 整行可点（含回车），通常跳详情 |
| `selectedKey?` | `string \| null` | 当前选中行，左侧 2px 青条 |
| `selection?` | `{ selected: Set<string>; onChange(next) }` | 勾选列 |
| `loading?` | `boolean` | 无数据时显示「加载中…」 |
| `error?` | `unknown` | 真值即失败；无数据时显示「读取失败 · 重试」，有数据时在表上方一行 |
| `onRetry?` | `() => void` | 重试 |
| `emptyText` | `string` | 空状态文案 |
| `label` | `string` | 无障碍名称 |

`Column<T>`：`key`、`title`、`render(row)`、`width?`、`align?: "left" | "right"`、`priority?: 1 | 2 | 3 | 4`。

**窄屏列优先级**（< 1000px）：`priority` 为 1、2 的列始终可见；3 及以上收进行尾的「展开」，展开后在行下方逐列列出。桌面宽度下全部可见。未写 `priority` 视为 1。

```tsx
const [picked, setPicked] = useState<Set<string>>(new Set());
<Table<Operator>
  label="账号列表"
  columns={[
    { key: "name", title: "名称", render: (o) => o.username, priority: 1 },
    { key: "status", title: "状态", render: (o) => <StatusMark tone={o.active ? "ok" : "off"}>{o.active ? "启用" : "停用"}</StatusMark>, priority: 2 },
    { key: "node", title: "归属节点", render: (o) => o.home_node_name ?? "未分配", priority: 3 },
    { key: "quota", title: "额度", align: "right", render: (o) => "…", priority: 4 },
  ]}
  rows={operators.data}
  rowKey={(o) => o.id}
  onRowClick={(o) => navigate(`/operators/${o.id}`)}
  selection={{ selected: picked, onChange: setPicked }}
  loading={operators.loading}
  error={operators.error}
  onRetry={operators.reload}
  emptyText="还没有账号"
/>
```

---

## 状态与占用

### StatusMark
状态：形状 + 文字。`ok` ● 绿，`warn` ▲ 琥珀，`bad` ■ 砖红，`off` ○ 灰（文字次要色），`busy` ◐ 青（只给进行中）。

| prop | 类型 |
|---|---|
| `tone` | `"ok" \| "warn" \| "bad" \| "off" \| "busy"` |
| `children` | 文字（必填） |

```tsx
<StatusMark tone="bad">磁盘 93%</StatusMark>
```

### Meter
占用条，数字在条上。`value` 为 0–100，`null` 显示「—」。超过 `warnAt`（默认 75）为琥珀，超过 `badAt`（默认 90）为砖红，严格大于。

| prop | 类型 | 默认 |
|---|---|---|
| `value` | `number \| null` | |
| `label?` | `ReactNode` | 百分比文字 |
| `warnAt?` | `number` | 75 |
| `badAt?` | `number` | 90 |

```tsx
<Meter value={cpu} label={`${cpu}%`} />
<Meter value={usedPct} warnAt={80} badAt={95} />
```

### ReadingLine / PageHeader 里的数字
大读数用 CSS 类 `readout-num`（22/600，tabular-nums）；ID 与哈希用 `mono` 类。

---

## 控件

### Segmented
几选一，点击即切换（通常同时改 URL）。

| prop | 类型 |
|---|---|
| `label` | 无障碍名称 |
| `value` | 当前值 |
| `options` | `{ value, label, disabled? }[]` |
| `onChange` | `(v) => void` |

```tsx
<Segmented label="时间范围" value={days} options={[{ value: "1", label: "今天" }, { value: "7", label: "7 天" }]} onChange={setDays} />
```

### Switch
两态开关。只改表单草稿，保存才生效（由调用方负责）。

| prop | 类型 |
|---|---|
| `label` | 无障碍名称（不显示，文字由调用方放在旁边） |
| `checked` | `boolean` |
| `onChange` | `(next: boolean) => void` |
| `disabled?` | `boolean` |

```tsx
<label>允许外网访问 <Switch label="允许外网访问" checked={draft.open} onChange={(open) => setDraft({ ...draft, open })} /></label>
```

### Tabs 与 useUrlTab
分区页签，与 URL `?tab=` 同步。`useUrlTab` 读写参数，`Tabs` 只负责展示。切换时保留其他参数。参数值不在列表里时落到 `fallback`。

| API | 说明 |
|---|---|
| `useUrlTab(keys, fallback, param = "tab")` | 返回 `[当前页签, 切换函数]` |
| `Tabs({ items, value, onChange, label })` | `items: { key, label }[]` |

```tsx
const [tab, setTab] = useUrlTab(["overview", "sessions", "usage", "workspace"] as const, "overview");
<Tabs label="账号分区" value={tab} onChange={setTab} items={[{ key: "overview", label: "概况" }, { key: "sessions", label: "会话" }]} />
{tab === "overview" && <Overview />}
```

### InlineText
就地改文字或数字。点值进入输入，回车或失焦保存，Esc 放弃。去首尾空白后与原值相同则不发请求。保存中显示「保存中…」；失败弹 8 秒提示，值回到原值。

| prop | 类型 | 说明 |
|---|---|---|
| `value` | `string` | 当前值 |
| `onSave` | `(next: string) => Promise<void>` | 抛错即失败 |
| `kind?` | `"text" \| "number"` | 默认 text |
| `placeholder?` | `string` | 值为空时的显示，默认「未设置」 |
| `label` | `string` | 无障碍名称 |

```tsx
<InlineText label="节点名" value={node.name} onSave={async (name) => { await updateNode(token, node.id, { name }); reload(); }} />
```

### InlineSelect
就地选一项。点当前值展开选项，选中即保存；选中的就是当前值则不发请求。失败弹提示并保持原值。点外部或 Esc 收起。

| prop | 类型 |
|---|---|
| `value` | `string` |
| `options` | `{ value, label }[]` |
| `onSave` | `(next: string) => Promise<void>` |
| `label` | `string` |

```tsx
<InlineSelect label="模型分组" value={groupId} options={groups.map((g) => ({ value: g.id, label: g.name }))} onSave={(id) => setOperatorModelGroup(token, userId, id)} />
```

### Copyable
点击复制（ID、哈希、会话号）。悬停提示「点击复制」，成功提示「已复制」，失败提示「复制失败，请手动选中复制」。不冒泡。

| prop | 类型 |
|---|---|
| `value` | 要复制的文本 |
| `children?` | 显示内容，默认就是 `value` |
| `mono?` | 等宽字体 |

```tsx
<Copyable value={op.id} mono>{op.id.slice(0, 8)}…</Copyable>
```

### RelTime
时间组件：显示 `fmtTime` 口径，悬停显示 `fmtDateTime` 的精确时间。接受秒、毫秒、ISO 字符串或 Date；空值显示「—」。

### 时间格式（`src/format.ts`）
全站只用两个口径，不要自己拼时间字符串：

| 函数 | 用在哪 | 输出 |
|---|---|---|
| `fmtTime(v)` | 列表、概览、账号 / 节点 / 团队的「最近」「上次」类时间，即大部分显示位置 | 1 分钟内「刚刚」，1 小时内「N 分钟前」，今天「今天 HH:mm」，昨天「昨天 HH:mm」，今年「MM-DD HH:mm」，往年「YYYY-MM-DD HH:mm」 |
| `fmtDateTime(v)` | 日志文件、审计、需要精确到秒的地方，以及 `RelTime` 的悬停提示 | 固定「YYYY-MM-DD HH:mm:ss」，不随现在时间变 |

两者都接受 ISO 字符串、毫秒、秒级时间戳（小于 1e12 视为秒），空值显示「—」。

| prop | 类型 |
|---|---|
| `value` | `string \| number \| Date \| null \| undefined` |

```tsx
<RelTime value={node.last_heartbeat_at} />
```

### MoreMenu
「⋯」菜单，收纳低频操作。点项先收起再执行。禁用项写原因（`disabledReason`）。危险项 `danger: true`。Esc、点外部、滚动、窗口尺寸变化都会收起。

| 项 `MenuItem` | 说明 |
|---|---|
| `key`、`label` | |
| `onSelect` | 点击执行 |
| `danger?` | 危险语义 |
| `disabled?` | 禁用 |
| `disabledReason?` | 禁用时的原因（次要色，显示在项下） |

```tsx
<MoreMenu items={[
  { key: "rename", label: "改名", onSelect: openRename },
  { key: "delete", label: "删除节点", danger: true, onSelect: openDelete, disabled: online, disabledReason: "节点在线，先停用" },
]} />
```

---

## 块级与页面状态

### ErrorBar
页头下一条页面级错误，可带重试。`error` 接受任意错误，文案经 `friendlyError`。

| prop | 类型 |
|---|---|
| `error` | `unknown` |
| `onRetry?` | `() => void` |

```tsx
{nodes.error && <ErrorBar error={nodes.error} onRetry={nodes.reload} />}
```

### BlockState
块级状态。

- `hasData=false`：`loading` 显示「加载中…」；`error` 显示「■ 读取失败 · 重试」；都不是则渲染 `children`（放 `EmptyState`）。
- `hasData=true` 且 `error`：块内一行「读取失败 · 重试」，旁边写「上次更新于 HH:mm」（需要 `updatedAt`），`children` 照常显示旧数据。

| prop | 类型 |
|---|---|
| `loading?` | `boolean` |
| `error?` | `unknown`（真值即失败） |
| `onRetry?` | `() => void` |
| `updatedAt?` | `Date \| null` |
| `hasData?` | `boolean`，默认 false |

```tsx
<BlockState loading={r.loading} error={r.error} onRetry={r.reload} updatedAt={r.updatedAt} hasData={!!r.data}>
  {r.data && <Stats data={r.data} />}
</BlockState>
```

### EmptyState
空状态。`loading` 时显示「加载中…」，否则显示 `text`。

```tsx
<EmptyState text="这段时间没有人触发官方分类器。" />
```

### BackLink
返回上一级的链接，显示为「‹ 文字」。

```tsx
<BackLink to="/operators">账号</BackLink>
```

---

## 对话框与影响单

### Modal
居中单步表单。标题 + 内容 + 底部 `footer`。Esc、点遮罩、关闭按钮都会退出；`busy` 时全部无效。提交按钮写在 `footer` 里，用 `form` 属性关联表单。

| prop | 类型 |
|---|---|
| `open` | `boolean` |
| `title` | `string` |
| `onClose` | `() => void` |
| `busy?` | `boolean` |
| `footer?` | `ReactNode` |
| `children` | 内容 |

```tsx
<Modal open={open} title="新建模型分组" onClose={close} busy={saving}
  footer={<>
    <button className="btn" onClick={close} disabled={saving}>取消</button>
    <button className="btn btn-primary" form="group-form" disabled={saving}>{saving ? "创建中…" : "创建"}</button>
  </>}>
  <form id="group-form" onSubmit={submit}>…</form>
</Modal>
```

### ConfirmDialog
居中单步确认。取消、点遮罩、Esc、关闭都放弃。确认中按钮禁用并显示「处理中…」。`requireName` 给出时必须完整输入该名字才能确认。`danger` 用危险按钮。

| prop | 类型 | 说明 |
|---|---|---|
| `open` | `boolean` | |
| `title` | `string` | |
| `body` | `ReactNode` | 后果文案 |
| `confirmLabel?` | `string` | 默认「确认」 |
| `cancelLabel?` | `string` | 默认「取消」 |
| `danger?` | `boolean` | 危险按钮 |
| `busy?` | `boolean` | |
| `error?` | `string \| null` | 步骤内错误 |
| `requireName?` | `string` | 输入对象名才能确认 |
| `onConfirm` | `() => void` | |
| `onCancel` | `() => void` | |

```tsx
<ConfirmDialog open={!!delTarget} title="删除模型分组" body="成员会回到默认分组。" confirmLabel="删除" danger
  busy={busy} error={err} onConfirm={doDelete} onCancel={() => setDelTarget(null)} />
```

### ImpactSheet
右侧影响单（440px）。四格头固定为「动到谁 / 动到什么 / 能否撤回 / 现在」，正文 `children` 放在其后。Esc 与点遮罩可关，`busy` 时不可关。

| prop | 类型 | 说明 |
|---|---|---|
| `open` | `boolean` | |
| `title` | `string` | 如「迁移账号」 |
| `onClose` | `() => void` | |
| `busy?` | `boolean` | 处理中：主按钮「处理中…」，不可关 |
| `who` | `ReactNode` | 动到谁；批量用 `ImpactBatch` |
| `what` | `ReactNode` | 动到什么 |
| `undo` | `ReactNode` | 能否撤回 |
| `now` | `ReactNode` | 现在 |
| `children?` | `ReactNode` | 正文 |
| `precheck?` | `{ text, tone: "ok" \| "warn" \| "bad" }[]` | 预检清单（✓ ▲ ■） |
| `confirmName?` | `string` | 输入对象名以确认（主按钮需输入一致） |
| `failures?` | `{ name, reason }[]` | 批量部分失败：「失败 N 个：名字：原因」 |
| `error?` | `string \| null` | 单内错误 |
| `primary` | `{ label, onClick, danger?, disabled? }` | 底部主按钮 |

```tsx
<ImpactSheet
  open={sheet} title="删除账号" onClose={() => setSheet(false)} busy={busy}
  who={<ImpactBatch noun="账号" names={picked.map((o) => o.username)} />}
  what="账号数据、工作区、运行中的会话"
  undo="不能撤回"
  now={busy ? "处理中" : "未开始"}
  confirmName={picked.length === 1 ? picked[0].username : undefined}
  failures={failures}
  primary={{ label: "删除", danger: true, onClick: doDelete }}
>
  <p>删除后不可恢复。</p>
</ImpactSheet>
```

### ImpactBatch
「动到谁」的批量写法：「N 个{noun}」，可展开名单。

| prop | 类型 |
|---|---|
| `noun` | 如「账号」「节点」 |
| `names` | 名单 |

### OneTimeSecret
只显示一次的密码 / 凭证。只能按「我已保存」关闭；Esc 和点空白无效，没有关闭按钮。带复制。调用方在 `onSaved` 里把 `open` 置为 false。

| prop | 类型 |
|---|---|
| `open` | `boolean` |
| `title` | `string` |
| `secret` | `string` |
| `hint?` | `ReactNode` |
| `onSaved` | `() => void` |

```tsx
<OneTimeSecret open={!!secret} title="节点凭证" secret={secret ?? ""} hint="凭证只显示这一次，请立即复制到执行节点。" onSaved={() => setSecret(null)} />
```

---

## 结果提示

### ToastProvider / useToast / ToastView
- `ToastProvider` 已在 `main.tsx` 挂载，不用再管。
- `useToast()` 返回 `notify({ text, tone?, undo? })`。同一时间只一条，新的替换旧的。成功（`ok`，默认）4 秒，错误（`error`）8 秒。
- `undo: { label?, run }` 带「撤销」按钮：点了先收起提示，再执行 `run`。撤销失败由 `run` 自己报错。
- `ToastView` 只在外壳的底部区域渲染一次，页面不用管。

```tsx
const notify = useToast();
await deleteGroup(token, id);
notify({ text: "已删除分组", undo: { run: () => restoreGroup(token, id).then(reload) } });
```

---

## 钩子

### usePersistedState(key, initial)
记住的选择。键自动加前缀 `awb-admin:`，值为 JSON。存不进去（隐私模式）时只在本次会话内生效，不报错。

```tsx
const [days, setDays] = usePersistedState<"1" | "7" | "30">("overview.days", "7");
```

### usePolling(fetcher, intervalFor, deps?)
轮询读取。`intervalFor(data)` 决定下一次等多久（毫秒），可以随数据变（有进行中就快）。失败保留旧数据并记下 `error`。页面不可见时暂停，回到可见立即读一次。返回 `{ data, error, updatedAt, loading, reload }`。

```tsx
const ops = usePolling(() => listRunningMigrations(token), (d) => (d?.length ? 2000 : 60000), [token]);
```

### useEscape(enabled, onEsc)
启用时监听 Esc。

### useMediaQuery(query)
返回 `matches`，如 `useMediaQuery("(max-width: 999px)")`。

### useLeaveGuard(dirty, opts?)
有未保存修改时拦住离开，用于发版编辑、平台设置等编辑页。覆盖两种离开：

- 站内跳转（含侧栏链接、浏览器前进后退）：弹居中确认「放弃未保存的修改？」，「放弃并离开」继续，「留下」留在原地。
- 关闭或刷新标签页：挂 `beforeunload`，由浏览器给出离开提示。

判定「离开」：换路径就是离开；同一路径下，查询参数只要有一个不在 `allowParams` 里变了也算离开；只有 `allowParams` 里的参数变化则放行（同页切分区，草稿保留）。

`dirty` 为 false 时什么都不拦。返回的 `dialog` 必须渲染在页面里。需要 data router（App 已是 `createBrowserRouter`）。

| 参数 | 类型 | 说明 |
|---|---|---|
| `dirty` | `boolean` | 有未保存修改 |
| `opts.message?` | `string` | 确认框正文，默认「离开后，这里未保存的修改会丢失。」 |
| `opts.allowParams?` | `string[]` | 同路径下只有这些查询参数变化时放行，默认空（任何查询参数变化都拦） |

返回 `{ dialog: ReactNode }`。

```tsx
// 平台设置：切 ?section= 只是同页切分区，草稿保留，不拦
const { dialog } = useLeaveGuard(anyDirty, { allowParams: ["section"] });
// 发版编辑：切 ?v= 是换版本，要拦
const { dialog } = useLeaveGuard(dirty);
```

```tsx
const [draft, setDraft] = useState(saved);
const dirty = draft !== saved;
const { dialog } = useLeaveGuard(dirty);
return (
  <>
    {dialog}
    <button className="btn btn-primary" disabled={!dirty} onClick={save}>保存</button>
  </>
);
```
