/**
 * 团队模板的展示件，设置·团队模板和新建团队空间页共用，两边看到的同一个模板长得一样：
 * - `TemplateRow`：列表里的一行（模板库列表、新建页侧栏）
 * - `TemplateDetail`：取详情接口的快照，上面是名称、描述、发布信息和各类数量（点了跳到对应分类），
 *   下面按数字员工 / 小队 / Skill / 项目 / 自动化 / 目标逐类列出模板里的每一项
 */
import { LayoutTemplate } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Avatar } from '@/components/avatar/Avatar';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { scheduleSummary } from '../autopilots/autopilotData';
import { LoadFailed } from '../components/LoadStates';
import { useStatusLabel } from '../issues/pickers';
import { ProjectIcon } from '../projects/ProjectIcon';
import {
  useTemplateDetail,
  type TeamTemplate,
  type TemplateActorRef,
  type TemplateContent,
  type TemplateEmployee,
  type TemplateKind,
} from './model';
import { templateCounts } from './TemplateCard';

const SECTIONS: { kind: TemplateKind; field: keyof TemplateContent }[] = [
  { kind: 'employee', field: 'employees' },
  { kind: 'squad', field: 'squads' },
  { kind: 'skill', field: 'skills' },
  { kind: 'project', field: 'projects' },
  { kind: 'autopilot', field: 'autopilots' },
  { kind: 'goal', field: 'goals' },
];
const COMPARATOR: Record<string, string> = { gte: '≥', lte: '≤', eq: '=' };

export function TemplateIcon({ size = 36, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cn('flex shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-chip)] text-[var(--text-secondary)]', className)}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <LayoutTemplate size={Math.round(size * 0.45)} />
    </span>
  );
}

/** 「5 名数字员工 · 3 个 Skill」 */
export function useCountLine() {
  const { t } = useTranslation('teamTemplates');
  return (tpl: TeamTemplate) =>
    templateCounts(tpl)
      .map(({ kind, n }) => t(`count.${kind}`, { count: n }))
      .join(' · ');
}

/** 侧栏选中：和主侧栏一样的反色胶囊。行里写死颜色的字要加 PICK_INHERIT，否则深色主题下是浅底浅字 */
export const PICK_SELECTED =
  'aria-selected:bg-sidebar-item-active aria-selected:text-[var(--sidebar-item-active-foreground)] aria-selected:opacity-100';
export const PICK_INHERIT = 'group-aria-selected:text-inherit';
export const PICK_INHERIT_DIM = 'group-aria-selected:text-inherit group-aria-selected:opacity-60';

/**
 * 列表里的一行。`detail` 时（模板库）第二行写描述、右侧写数量和来源；否则（新建页侧栏）第二行只写数量。
 * 选中态由调用方给属性：`aria-selected`（新建页侧栏）是和主侧栏同款的反色胶囊，里面的字跟着反色；
 * `aria-current`（模板库，正在看详情的那行）只加一层浅底。
 */
export function TemplateRow({
  template,
  detail,
  className,
  ...rest
}: { template: TeamTemplate; detail?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const { t } = useTranslation('teamTemplates');
  const countLine = useCountLine();
  return (
    <button
      type="button"
      aria-label={template.name}
      className={cn(
        'group flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
        'enabled:[&:not([aria-selected=true])]:hover:bg-[var(--surface-hover)] disabled:cursor-default disabled:opacity-40',
        PICK_SELECTED,
        'aria-[current=true]:bg-[var(--surface-chip)]',
        className,
      )}
      {...rest}
    >
      <TemplateIcon className={PICK_INHERIT} />
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-13 font-medium text-[var(--text-primary)]', PICK_INHERIT)}>{template.name}</span>
        <span className={cn('block truncate text-12 text-[var(--text-tertiary)]', PICK_INHERIT_DIM)}>
          {detail ? template.description || countLine(template) : countLine(template)}
        </span>
      </span>
      {detail && (
        <span className="hidden shrink-0 flex-col items-end text-12 text-[var(--text-tertiary)] sm:flex">
          <span>{countLine(template)}</span>
          {template.source_space_name && <span>{t('card.from', { name: template.source_space_name })}</span>}
        </span>
      )}
    </button>
  );
}

/** 模板头部：头像叠图、名称、描述、发布人 / 来源 / 装过几次，各类数量做成跳转到对应分类的小按钮 */
function TemplateHero({ template, content, idPrefix }: { template: TeamTemplate; content?: TemplateContent; idPrefix: string }) {
  const { t } = useTranslation('teamTemplates');
  const faces = (content?.employees ?? []).slice(0, 3);
  const meta = [
    template.published_by_name && t('card.by', { name: template.published_by_name }),
    template.source_space_name && t('card.from', { name: template.source_space_name }),
    t('card.installs', { count: template.install_count ?? 0 }),
  ].filter(Boolean);
  return (
    <div className="flex items-start gap-4 border-b border-[var(--settings-theme-card-border)] pb-5">
      {faces.length ? (
        <span className="relative size-12 shrink-0" aria-hidden>
          {faces.map((e, i) => (
            <span
              key={e.key}
              className={cn(
                'absolute rounded-lg ring-2 ring-content-area',
                i === 0 && 'left-0 top-0',
                i === 1 && 'right-0 top-[18%]',
                i === 2 && 'bottom-0 left-[18%]',
              )}
            >
              <Avatar kind="employee" name={e.name} avatar={e.avatar} size="sm" />
            </span>
          ))}
        </span>
      ) : (
        <TemplateIcon size={48} />
      )}
      <div className="min-w-0 flex-1">
        <h2 className="text-20 font-semibold text-[var(--text-primary)]">{template.name}</h2>
        {template.description && <p className="mt-1 text-13 text-[var(--text-secondary)]">{template.description}</p>}
        <p className="mt-1.5 text-12 text-[var(--text-tertiary)]">{meta.join(' · ')}</p>
        {content && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {SECTIONS.filter(({ field }) => content[field]?.length).map(({ kind, field }) => (
              <button
                key={kind}
                type="button"
                className="rounded-full bg-[var(--surface-chip)] px-2.5 py-0.5 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                onClick={() => document.getElementById(`${idPrefix}-${kind}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                {t(`count.${kind}`, { count: content[field]?.length ?? 0 })}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Chip({ children, warn }: { children: ReactNode; warn?: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-12',
        warn ? 'bg-[var(--warning-bg-soft)] text-[var(--warning-fg)]' : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
      )}
    >
      {children}
    </span>
  );
}

function ListCard({ children }: { children: ReactNode }) {
  return <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden')}>{children}</div>;
}

function Item({ icon, title, badge, children }: { icon: ReactNode; title: string; badge?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-3.5 py-3">
      <span className="flex size-8 shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-13 font-medium text-[var(--text-primary)]">
          {title}
          {badge}
        </div>
        {children}
      </div>
    </div>
  );
}

const Desc = ({ text }: { text?: string }) => (text ? <p className="text-12 text-[var(--text-secondary)]">{text}</p> : null);
const Meta = ({ children }: { children: ReactNode }) => (
  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-12 text-[var(--text-tertiary)]">{children}</div>
);

/** 快照里每一类逐项列出 */
function TemplateContents({ content, idPrefix, narrow }: { content: TemplateContent; idPrefix: string; narrow?: boolean }) {
  const { t } = useTranslation('teamTemplates');
  const { t: ta } = useTranslation('teamAutopilots');
  const statusLabel = useStatusLabel();
  const employees = content.employees ?? [];
  const byKey = new Map(employees.map((e) => [e.key, e]));
  const skillName = new Map((content.skills ?? []).map((s) => [s.key, s.name]));
  const squadName = new Map((content.squads ?? []).map((q) => [q.key, q.name]));
  const workflows = new Map((content.workflows ?? []).map((w) => [w.key, w]));

  const person = (e: TemplateEmployee | undefined) =>
    e ? (
      <span className="inline-flex items-center gap-1">
        <Avatar kind="employee" name={e.name} avatar={e.avatar} size="xs" />
        {e.name}
      </span>
    ) : null;
  const actor = (ref?: TemplateActorRef) =>
    !ref?.key ? null : ref.type === 'squad' ? squadName.get(ref.key) ?? null : person(byKey.get(ref.key));

  const render: Record<TemplateKind, () => ReactNode> = {
    employee: () => (
      <div className={cn('grid gap-2.5', !narrow && 'sm:grid-cols-2')}>
        {employees.map((e) => (
          <div key={e.key} className={cn(SETTINGS_CARD_CLASS, 'gap-2 p-3.5')} data-testid="template-employee">
            <div className="flex items-center gap-2.5">
              <Avatar kind="employee" name={e.name} avatar={e.avatar} size="md" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-13 font-medium text-[var(--text-primary)]">{e.name}</div>
                {e.description && <div className="line-clamp-2 text-12 text-[var(--text-secondary)]">{e.description}</div>}
              </div>
            </div>
            {(e.skill_keys?.length || e.env_keys?.length) ? (
              <div className="flex flex-wrap gap-1.5">
                {(e.skill_keys ?? []).map((k) => skillName.get(k) && <Chip key={k}>{skillName.get(k)}</Chip>)}
                {e.env_keys?.length ? <Chip warn>{t('detail.fillEnv', { names: e.env_keys.join('、') })}</Chip> : null}
              </div>
            ) : null}
            {e.instructions && (
              <details className="group text-12">
                <summary className="cursor-pointer select-none font-medium text-[var(--text-primary)] marker:content-none">
                  <span className="group-open:hidden">{t('detail.showInstructions')}</span>
                  <span className="hidden group-open:inline">{t('detail.hideInstructions')}</span>
                </summary>
                <p className="mt-1.5 whitespace-pre-wrap rounded-md bg-[var(--surface-chip)] px-2.5 py-2 text-[var(--text-secondary)]">
                  {e.instructions}
                </p>
              </details>
            )}
          </div>
        ))}
      </div>
    ),
    squad: () => (
      <ListCard>
        {(content.squads ?? []).map((q) => {
          const members = (q.members ?? []).map((m) => byKey.get(m.employee_key ?? '')).filter(Boolean) as TemplateEmployee[];
          return (
            <Item key={q.key} icon={<Avatar kind="squad" name={q.name} avatar={q.avatar} size="sm" />} title={q.name}>
              <Desc text={q.description} />
              <Meta>
                {q.leader_key && (
                  <>
                    {t('detail.leader')} {person(byKey.get(q.leader_key))}
                  </>
                )}
                {members.length > 0 && <span>· {t('detail.members', { names: members.map((m) => m.name).join('、') })}</span>}
              </Meta>
            </Item>
          );
        })}
      </ListCard>
    ),
    skill: () => (
      <ListCard>
        {(content.skills ?? []).map((s) => {
          const users = employees.filter((e) => e.skill_keys?.includes(s.key));
          return (
            <Item key={s.key} icon={<TemplateIcon size={28} />} title={s.name}>
              <Desc text={s.description} />
              {(s.files?.length || users.length > 0) && (
                <Meta>
                  {s.files?.length ? <span>{t('detail.files', { count: s.files.length })}</span> : null}
                  {users.length > 0 && <span>{s.files?.length ? '· ' : ''}{t('detail.usedBy', { names: users.map((u) => u.name).join('、') })}</span>}
                </Meta>
              )}
            </Item>
          );
        })}
      </ListCard>
    ),
    project: () => (
      <ListCard>
        {(content.projects ?? []).map((p) => {
          const wf = p.workflow_key ? workflows.get(p.workflow_key) : undefined;
          return (
            <Item key={p.key} icon={<ProjectIcon value={p.icon ?? ''} size={18} />} title={p.title}>
              <Desc text={p.description} />
              {(p.lead_key || wf) && (
                <Meta>
                  {p.lead_key && (
                    <>
                      {t('detail.lead')} {person(byKey.get(p.lead_key))}
                    </>
                  )}
                  {wf && <span>{p.lead_key ? '· ' : ''}{t('detail.workflow', { name: wf.name })}</span>}
                </Meta>
              )}
              {wf?.steps?.length ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  {wf.steps.map((s, i) => (
                    <span key={s.status_key} className="inline-flex items-center gap-1">
                      {i > 0 && <span className="text-11 text-[var(--text-tertiary)]">→</span>}
                      <Chip>{s.status?.name ?? statusLabel(undefined, s.status_key)}</Chip>
                    </span>
                  ))}
                </div>
              ) : null}
            </Item>
          );
        })}
      </ListCard>
    ),
    autopilot: () => (
      <ListCard>
        {(content.autopilots ?? []).map((a) => (
          <Item key={a.key} icon={<TemplateIcon size={28} />} title={a.title} badge={<Chip warn>{t('detail.paused')}</Chip>}>
            <Desc text={a.description} />
            <Meta>
              {(a.triggers ?? []).map((tr) => scheduleSummary(ta, tr.cron_expression ?? null, tr.timezone ?? null)).filter(Boolean).join('；')}
              {actor(a.assignee) && (
                <>
                  <span>·</span> {t('detail.assignee')} {actor(a.assignee)}
                </>
              )}
            </Meta>
          </Item>
        ))}
      </ListCard>
    ),
    goal: () => (
      <ListCard>
        {(content.goals ?? []).map((g) => (
          <Item key={g.key} icon={<TemplateIcon size={28} />} title={g.title}>
            <Desc text={g.description} />
            {actor(g.owner) && (
              <Meta>
                {t('detail.owner')} {actor(g.owner)}
              </Meta>
            )}
            {g.key_results?.length ? (
              <ul className="mt-1.5 list-disc pl-4 text-12 text-[var(--text-secondary)]">
                {g.key_results.map((k, i) => (
                  <li key={i}>
                    {[k.name, k.target_value != null && k.target_value !== '' && `${COMPARATOR[k.comparator ?? ''] ?? ''} ${k.target_value}${k.unit ? ` ${k.unit}` : ''}`]
                      .filter(Boolean)
                      .join(' ')}
                  </li>
                ))}
              </ul>
            ) : null}
          </Item>
        ))}
      </ListCard>
    ),
  };

  return (
    <div className="flex flex-col">
      {SECTIONS.filter(({ field }) => content[field]?.length).map(({ kind, field }) => (
        <section key={kind} id={`${idPrefix}-${kind}`} aria-label={t(`kinds.${kind}`)} className="scroll-mt-3 pt-5">
          <h3 className="mb-2.5 flex items-baseline gap-2 text-13 font-semibold text-[var(--text-primary)]">
            {t(`kinds.${kind}`)}
            <span className="text-12 font-normal text-[var(--text-tertiary)]">{content[field]?.length}</span>
          </h3>
          {render[kind]()}
        </section>
      ))}
    </div>
  );
}

/**
 * 一个模板的完整详情：先用列表里已有的字段画头部，快照取回来后补上各类内容。
 * `idPrefix` 区分同一页里的两份详情（分类锚点用），`narrow` 时数字员工排一列（抽屉里）。
 * `children` 插在头部和内容之间（新建团队空间页把名称、团队助手放在这里），`contentsTitle` 给内容加个总标题。
 */
export function TemplateDetail({
  template,
  idPrefix,
  narrow,
  contentsTitle,
  children,
}: {
  template: TeamTemplate;
  idPrefix: string;
  narrow?: boolean;
  contentsTitle?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation('teamTemplates');
  const { template: detail, loading, loadError, refresh } = useTemplateDetail(template.id);
  const content = detail?.content;
  return (
    <div>
      <TemplateHero template={detail ?? template} content={content} idPrefix={idPrefix} />
      {children}
      <div className={cn(contentsTitle !== undefined && 'pt-7')}>
        {contentsTitle}
        {loadError ? (
          <div className="pt-5">
            <LoadFailed onRetry={refresh} />
          </div>
        ) : loading || !content ? (
          <p className="pt-5 text-13 text-[var(--text-secondary)]">{t('loading')}</p>
        ) : (
          <TemplateContents content={content} idPrefix={idPrefix} narrow={narrow} />
        )}
      </div>
    </div>
  );
}
