/**
 * AWB 产品：Claude 原生插件装到远程 operator 个人 HOME。
 * 不走 Ghost / .cindy。
 */
import { useCallback, useEffect, useState } from 'react';
import { Upload, Trash2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  PLUGIN_MANAGEMENT_CARD_GRID_CLASS,
  PluginManagementLayout,
  PluginManagementPage,
} from '@/features/plugin/PluginManagementLayout';
import {
  AwbClaudePluginDetailView,
  type AwbDetailPlugin,
  type AwbDetailPluginCommand,
} from '@/features/plugin/AwbClaudePluginDetailView';

export function AwbClaudePluginPage() {
  const { confirm } = useConfirmDialog();
  const [plugins, setPlugins] = useState<AwbDetailPlugin[]>([]);
  const [commands, setCommands] = useState<AwbDetailPluginCommand[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await window.electronAPI.awb.listPlugins();
      setPlugins(Array.isArray(res.plugins) ? res.plugins : []);
      setCommands(Array.isArray(res.commands) ? res.commands : []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载插件失败');
      setPlugins([]);
      setCommands([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleImport = useCallback(async (mode: 'file' | 'folder' = 'folder') => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await window.electronAPI.awb.importPlugin({ mode });
      if (res.canceled) return;
      toast.success(`已安装 ${res.name ?? '插件'} 到远程个人`);
      await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '安装失败');
    } finally {
      setBusy(false);
    }
  }, [busy, reload]);

  const handleUninstall = useCallback(
    async (name: string) => {
      const ok = await confirm({
        title: '卸载插件',
        description: `从远程个人目录删除 ${name}？`,
        confirmText: '卸载',
        cancelText: '取消',
      });
      if (!ok) return;
      setBusy(true);
      try {
        await window.electronAPI.awb.uninstallPlugin(name);
        toast.success(`已卸载 ${name}`);
        if (selectedName === name) setSelectedName(null);
        await reload();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '卸载失败');
      } finally {
        setBusy(false);
      }
    },
    [confirm, reload, selectedName],
  );

  const handleToggleEnabled = useCallback(
    async (name: string, enabled: boolean) => {
      if (busy) return;
      setBusy(true);
      try {
        await window.electronAPI.awb.setPluginEnabled(name, enabled);
        toast.success(enabled ? `已启用 ${name}` : `已停用 ${name}`);
        await reload();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '操作失败');
      } finally {
        setBusy(false);
      }
    },
    [busy, reload],
  );

  const q = query.trim().toLowerCase();
  const visible = q
    ? plugins.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (p.description ?? '').toLowerCase().includes(q),
      )
    : plugins;

  const selected =
    selectedName === null ? null : (plugins.find((p) => p.name === selectedName) ?? null);
  if (selected) {
    const selectedCommands = commands.filter((c) => c.plugin === selected.name);
    return (
      <AwbClaudePluginDetailView
        plugin={selected}
        commands={selectedCommands}
        busy={busy}
        onBack={() => setSelectedName(null)}
        onToggleEnabled={handleToggleEnabled}
        onUninstall={handleUninstall}
      />
    );
  }

  return (
    <PluginManagementLayout
      activeTab="plugins"
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder="搜索插件"
      clearSearchLabel="清除搜索"
    >
      <main className="relative h-full w-full overflow-x-hidden overflow-y-auto bg-[var(--surface)] [scrollbar-gutter:stable_both-edges]">
        <PluginManagementPage className="gap-10">
          <header className="plugin-motion-page-header flex items-start justify-between gap-4">
            <div className="min-w-0 pt-1">
              <h1 className="text-28 font-medium leading-tight text-[var(--text-primary)]">插件</h1>
              <p className="mt-2 max-w-2xl text-14 leading-6 text-[var(--text-secondary)]">
                Claude Code 原生插件，安装到当前 AWB 账号的个人目录（~/.claude/plugins）。
                这里的插件命令只在 Claude Code 会话里出现；Codex 不支持插件，它的
                「/」面板不会列出这些命令。
              </p>
            </div>
            <div className="mt-1 flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => void handleImport('folder')}
                disabled={busy}
                className={cn(
                  'inline-flex h-9 items-center gap-2 rounded-full border border-[var(--border-default)]',
                  'bg-[var(--surface-elevated)] px-3.5 text-12 font-medium text-[var(--text-primary)] shadow-[var(--plugin-card-shadow)]',
                  'hover:border-[var(--text-tertiary)] hover:bg-[var(--surface-hover-soft)] active:scale-[0.98]',
                  'disabled:cursor-not-allowed disabled:opacity-50',
                )}
              >
                <Upload size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>导入文件夹</span>
              </button>
              <button
                type="button"
                onClick={() => void handleImport('file')}
                disabled={busy}
                className={cn(
                  'inline-flex h-9 items-center rounded-full border border-[var(--border-default)]',
                  'bg-[var(--surface-elevated)] px-3 text-12 font-medium text-[var(--text-secondary)]',
                  'hover:border-[var(--text-tertiary)] disabled:opacity-50',
                )}
              >
                导入压缩包
              </button>
            </div>
          </header>

          <section className="plugin-motion-page-section min-w-0">
            <div className="mb-3 text-13 font-medium text-[var(--text-secondary)]">
              已安装 {visible.length}
            </div>
            {loading ? (
              <div className="rounded-[12px] border-[0.5px] border-[var(--border-default)] px-4 py-5 text-13 text-[var(--text-secondary)]">
                正在读取远程插件…
              </div>
            ) : visible.length === 0 ? (
              <div className="rounded-[12px] border-[0.5px] border-[var(--border-default)] px-4 py-5 text-13 leading-5 text-[var(--text-secondary)]">
                还没有安装 Claude 插件。导入包含 plugin.json 的文件夹或 zip。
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
                      onClick={() => setSelectedName(plugin.name)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelectedName(plugin.name);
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
                            void handleUninstall(plugin.name);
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
        </PluginManagementPage>
      </main>
    </PluginManagementLayout>
  );
}
