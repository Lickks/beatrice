/**
 * AWB 产品：Claude / Codex 原生插件装到远程 operator 个人 HOME。
 * 不走 Ghost / .cindy。两个引擎的插件格式、生效方式都不一样（见服务端
 * fs.py 的 Codex 插件模块注释），靠 Tab 切换分开看、分开装卸载/启停，
 * 不合并成一份列表。
 */
import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  PLUGIN_MANAGEMENT_CARD_GRID_CLASS,
  PluginManagementLayout,
  PluginManagementPage,
} from '@/features/plugin/PluginManagementLayout';
import { AddPackageDialog } from '@/features/plugin/AddPackageDialog';
import {
  AwbClaudePluginDetailView,
  type AwbDetailPlugin,
  type AwbDetailPluginCommand,
} from '@/features/plugin/AwbClaudePluginDetailView';

type AwbPluginAgent = 'claude-code' | 'codex';

interface AwbPluginEngineState {
  agent: AwbPluginAgent;
  plugins: AwbDetailPlugin[];
  commands: AwbDetailPluginCommand[];
  loading: boolean;
  busy: boolean;
  reload: () => Promise<void>;
  handleImport: (mode: 'file' | 'folder') => Promise<void>;
  // marketplace 用来消歧同名插件（平台 zip 装的 vs AI 自己装的），由列表项带下来。
  handleUninstall: (name: string, marketplace?: string) => Promise<void>;
  handleToggleEnabled: (name: string, enabled: boolean, marketplace?: string) => Promise<void>;
  handleRefreshFromSource: (plugin: AwbDetailPlugin) => Promise<void>;
}

function useAwbPluginEngineSection(
  agent: AwbPluginAgent,
  confirm: ReturnType<typeof useConfirmDialog>['confirm'],
  clearSelection: (name: string) => void,
): AwbPluginEngineState {
  const [plugins, setPlugins] = useState<AwbDetailPlugin[]>([]);
  const [commands, setCommands] = useState<AwbDetailPluginCommand[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await window.electronAPI.awb.listPlugins(agent);
      setPlugins(Array.isArray(res.plugins) ? res.plugins : []);
      setCommands(Array.isArray(res.commands) ? res.commands : []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载插件失败');
      setPlugins([]);
      setCommands([]);
    } finally {
      setLoading(false);
    }
  }, [agent]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleImport = useCallback(
    async (mode: 'file' | 'folder') => {
      if (busy) return;
      setBusy(true);
      try {
        const res = await window.electronAPI.awb.importPlugin({ agent, mode });
        if (res.canceled) return;
        toast.success(`已安装 ${res.name ?? '插件'} 到远程个人`);
        await reload();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '安装失败');
      } finally {
        setBusy(false);
      }
    },
    [agent, busy, reload],
  );

  const handleUninstall = useCallback(
    async (name: string, marketplace?: string) => {
      const ok = await confirm({
        title: '卸载插件',
        description: `从远程个人目录删除 ${name}？`,
        confirmText: '卸载',
        cancelText: '取消',
      });
      if (!ok) return;
      setBusy(true);
      try {
        await window.electronAPI.awb.uninstallPlugin(name, agent, marketplace);
        toast.success(`已卸载 ${name}`);
        clearSelection(name);
        await reload();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '卸载失败');
      } finally {
        setBusy(false);
      }
    },
    [agent, clearSelection, confirm, reload],
  );

  const handleToggleEnabled = useCallback(
    async (name: string, enabled: boolean, marketplace?: string) => {
      if (busy) return;
      setBusy(true);
      try {
        const res = await window.electronAPI.awb.setPluginEnabled(name, enabled, agent, marketplace);
        // codex 会把开关推给活着的 daemon 当场生效（不重启、不断别人的会话）；没在
        // 跑时留给下次 spawn。Claude 那边没有这个字段，按"已生效"说即可。
        const live = agent === 'codex' ? res.appliedLive : true;
        const verb = enabled ? '已启用' : '已停用';
        toast.success(live ? `${verb} ${name}` : `${verb} ${name}，下次开始新对话时生效`);
        await reload();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '操作失败');
      } finally {
        setBusy(false);
      }
    },
    [agent, busy, reload],
  );

  // 重新拉来源链接覆盖安装；重装会把插件设回启用，原来停用的再停回去
  const handleRefreshFromSource = useCallback(
    async (plugin: AwbDetailPlugin) => {
      if (busy || !plugin.sourceUrl) return;
      setBusy(true);
      try {
        const res = await window.electronAPI.awb.addPackage({
          kind: 'plugin',
          agent,
          source: 'url',
          url: plugin.sourceUrl,
          overwrite: true,
        });
        if (plugin.enabled === false) {
          await window.electronAPI.awb.setPluginEnabled(res.name || plugin.name, false, agent, plugin.marketplace);
        }
        toast.success(`已从来源更新 ${res.name || plugin.name}`);
        await reload();
      } catch (err) {
        toast.error(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : '更新失败');
      } finally {
        setBusy(false);
      }
    },
    [agent, busy, reload],
  );

  return {
    agent,
    plugins,
    commands,
    loading,
    busy,
    reload,
    handleImport,
    handleUninstall,
    handleToggleEnabled,
    handleRefreshFromSource,
  };
}

function AwbPluginEngineSection({
  emptyHint,
  query,
  state,
  onSelect,
}: {
  emptyHint: string;
  query: string;
  state: AwbPluginEngineState;
  onSelect: (name: string) => void;
}) {
  const { agent, plugins, loading, busy, reload, handleImport, handleUninstall } = state;
  const [adding, setAdding] = useState(false);
  const visible = query
    ? plugins.filter(
        (p) =>
          p.name.toLowerCase().includes(query) || (p.description ?? '').toLowerCase().includes(query),
      )
    : plugins;

  return (
    <section className="plugin-motion-page-section min-w-0">
      <div className="mb-3 flex items-center justify-between gap-4">
        <div className="text-13 font-medium text-[var(--text-secondary)]">
          已安装 {visible.length}
        </div>
        <button
          type="button"
          onClick={() => setAdding(true)}
          disabled={busy}
          className={cn(
            'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-default)]',
            'bg-[var(--surface-elevated)] px-3 text-12 font-medium text-[var(--text-primary)] shadow-[var(--plugin-card-shadow)]',
            'hover:border-[var(--text-tertiary)] hover:bg-[var(--surface-hover-soft)] active:scale-[0.98]',
            'disabled:cursor-not-allowed disabled:opacity-50',
          )}
        >
          <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>添加插件</span>
        </button>
        <AddPackageDialog
          open={adding}
          onOpenChange={setAdding}
          kind="plugin"
          agent={agent}
          onLocalImport={(mode) => void handleImport(mode)}
          onAdded={() => void reload()}
        />
      </div>
      {loading ? (
        <div className="rounded-[12px] border-[0.5px] border-[var(--border-default)] px-4 py-5 text-13 text-[var(--text-secondary)]">
          正在读取远程插件…
        </div>
      ) : visible.length === 0 ? (
        <div className="rounded-[12px] border-[0.5px] border-[var(--border-default)] px-4 py-5 text-13 leading-5 text-[var(--text-secondary)]">
          {emptyHint}
        </div>
      ) : (
        <div className={PLUGIN_MANAGEMENT_CARD_GRID_CLASS}>
          {visible.map((plugin) => {
            const enabled = plugin.enabled !== false;
            return (
              <div
                key={plugin.name}
                role="button"
                tabIndex={0}
                aria-label={`查看 ${plugin.name} 详情`}
                onClick={() => onSelect(plugin.name)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(plugin.name);
                  }
                }}
                className={cn(
                  'flex min-h-[100px] flex-col gap-2 rounded-[12px] border-[0.5px] border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 shadow-[var(--plugin-card-shadow)]',
                  'cursor-pointer transition-[border-color,background-color] hover:border-[var(--text-tertiary)] hover:bg-[var(--surface-hover-soft)]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-[var(--msg-assistant-text)]">
                      {plugin.name}
                    </div>
                    {plugin.description ? (
                      <p className="mt-1 line-clamp-2 text-xs text-[var(--cmd-palette-item-meta)]">
                        {plugin.description}
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleUninstall(plugin.name, plugin.marketplace);
                    }}
                    className="shrink-0 rounded-full p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    aria-label={`卸载 ${plugin.name}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <span className="truncate text-11 text-[var(--cmd-palette-item-meta)]">
                    {plugin.version ? `v${plugin.version} · ` : ''}远程个人
                  </span>
                  {!enabled ? (
                    <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-tertiary)]">
                      已停用
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function AwbClaudePluginPage() {
  const { confirm } = useConfirmDialog();
  const [selected, setSelected] = useState<{ agent: AwbPluginAgent; name: string } | null>(null);
  const [activeEngine, setActiveEngine] = useState<AwbPluginAgent>('claude-code');
  const [query, setQuery] = useState('');

  const clearSelectionIfMatches = useCallback((name: string) => {
    setSelected((cur) => (cur?.name === name ? null : cur));
  }, []);

  const claude = useAwbPluginEngineSection('claude-code', confirm, clearSelectionIfMatches);
  const codex = useAwbPluginEngineSection('codex', confirm, clearSelectionIfMatches);

  const activeSection = selected?.agent === 'codex' ? codex : claude;
  const selectedPlugin = selected
    ? (activeSection.plugins.find((p) => p.name === selected.name) ?? null)
    : null;

  if (selectedPlugin) {
    const selectedCommands = activeSection.commands.filter((c) => c.plugin === selectedPlugin.name);
    return (
      <AwbClaudePluginDetailView
        plugin={selectedPlugin}
        commands={selectedCommands}
        busy={activeSection.busy}
        onBack={() => setSelected(null)}
        onToggleEnabled={activeSection.handleToggleEnabled}
        onUninstall={activeSection.handleUninstall}
        onRefreshFromSource={activeSection.handleRefreshFromSource}
      />
    );
  }

  const q = query.trim().toLowerCase();
  const activeState = activeEngine === 'codex' ? codex : claude;

  return (
    <PluginManagementLayout
      activeTab="plugins"
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder="搜索插件"
      clearSearchLabel="清除搜索"
    >
      <main className="app-wallpaper-surface relative h-full w-full overflow-x-hidden overflow-y-auto bg-[var(--surface)] [scrollbar-gutter:stable_both-edges]">
        <PluginManagementPage className="gap-10">
          <header className="plugin-motion-page-header flex items-start justify-between gap-4">
            <div className="min-w-0 pt-1">
              <h1 className="text-28 font-medium leading-tight text-[var(--text-primary)]">插件</h1>
              <p className="mt-2 max-w-2xl text-14 leading-6 text-[var(--text-secondary)]">
                扩展 Beatrice 能力的工具与集成。
              </p>
            </div>
            <div
              className="mt-2 flex shrink-0 items-center gap-4"
              role="tablist"
              aria-label="插件引擎切换"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeEngine === 'claude-code'}
                onClick={() => setActiveEngine('claude-code')}
                className={cn(
                  'text-13 font-medium transition-colors',
                  activeEngine === 'claude-code'
                    ? 'text-[var(--text-primary)]'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
                )}
              >
                Claude Code
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeEngine === 'codex'}
                onClick={() => setActiveEngine('codex')}
                className={cn(
                  'text-13 font-medium transition-colors',
                  activeEngine === 'codex'
                    ? 'text-[var(--text-primary)]'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
                )}
              >
                Codex
              </button>
            </div>
          </header>

          <AwbPluginEngineSection
            emptyHint={
              activeEngine === 'codex'
                ? '还没有安装 Codex 插件。点「添加插件」从本地、GitHub 或这台电脑导入。'
                : '还没有安装 Claude Code 插件。点「添加插件」从本地、GitHub 或这台电脑导入。'
            }
            query={q}
            state={activeState}
            onSelect={(name) => setSelected({ agent: activeEngine, name })}
          />
        </PluginManagementPage>
      </main>
    </PluginManagementLayout>
  );
}
