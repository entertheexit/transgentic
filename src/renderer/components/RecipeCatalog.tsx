import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, Download, RefreshCw, Settings2, RotateCcw, Check, Star } from 'lucide-react';
import { getProviderIconComponent } from '../utils/providerTheme.js';
import { runtimeProviderId, compareRecipeVersions, type RecipeCatalogSnapshot } from '../../shared/recipeCatalog.js';

const actionClass = 'inline-flex items-center justify-center gap-1 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-[10px] font-mono font-semibold text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-50';
const badgeClass = 'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[9px] font-mono font-semibold';
const groups = { webview: 'WebView', cli: 'CLI', api: 'Cloud API', local: 'Local LLM' };

export function RecipeCatalog({ initiallyExpanded = false, localOnly = false, allowRestore = false, onInstalled, onOpenLocal, onOpenApi }: { initiallyExpanded?: boolean; localOnly?: boolean; allowRestore?: boolean; onInstalled?: () => Promise<void>; onOpenLocal?: (repository: string) => void; onOpenApi?: (repository: string) => void }) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [snapshot, setSnapshot] = useState<RecipeCatalogSnapshot>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async (refresh: boolean) => {
    const api = window.transgenticApi;
    if (!api?.getRecipeCatalog) throw new Error('Recipe catalog unavailable');
    setSnapshot(await api.getRecipeCatalog(refresh));
  }, []);

  useEffect(() => {
    if (expanded && !snapshot) void load(false).catch(reason => setError(String(reason)));
  }, [expanded, snapshot, load]);

  async function run(repository?: string) {
    setBusy(repository || 'refresh');
    setError('');
    try {
      if (repository) {
        const install = window.transgenticApi?.downloadOfficialRecipe;
        if (!install) throw new Error('Recipe installer unavailable');
        await install(repository);
        await onInstalled?.();
      }
      await load(!repository);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy('');
    }
  }

  const missing = snapshot?.recipes.filter(recipe => recipe.configured && !recipe.installedVersion) || [];
  async function restore() {
    const install = window.transgenticApi?.downloadOfficialRecipe;
    if (!install) {
      setError('Recipe installer unavailable');
      return;
    }
    setError('');
    setBusy('restore');
    const failures: string[] = [];
    try {
      for (const recipe of missing) {
        try {
          await install(recipe.repository);
        } catch (reason) {
          failures.push(recipe.repository + ' — ' + String(reason));
        }
      }
      if (failures.length < missing.length) await onInstalled?.();
      await load(false);
    } catch (reason) {
      failures.push(String(reason));
    } finally {
      setError(failures.join('\n'));
      setBusy('');
    }
  }

  const develop = snapshot?.source === 'workspace';
  return <section className="rounded-xl border border-white/10 bg-black/30 p-4 text-xs">
    <header className="flex items-center gap-2">
      <h3 className="grow"><button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 text-left font-semibold text-slate-100">
        <ChevronDown size={14} className={expanded ? '' : '-rotate-90'} />Support recipes
      </button></h3>
      {expanded && snapshot && !develop && <button disabled={!!busy} onClick={() => void run()} title="Refresh recipes" aria-label="Refresh recipes" className={actionClass}><RefreshCw size={14} className={busy === 'refresh' ? 'animate-spin' : undefined} /></button>}
    </header>
    {expanded && <>
    {!develop && allowRestore && missing.length > 0 &&
      <button disabled={!!busy} onClick={() => void restore()} className={actionClass}><RotateCcw size={12} />
        {busy === 'restore' ? 'Restoring…' : 'Restore configured providers'} ({missing.length})
      </button>}
    <div role="status" className="mt-2 whitespace-pre-line text-slate-400">
      {error || snapshot?.warning || (!snapshot ? 'Loading recipes…' : !snapshot.recipes.some(recipe => !localOnly || recipe.local) ? 'No recipes available.' : '')}
    </div>
    {Object.entries(groups).map(([key, title]) => {
      if (localOnly && key !== 'local') return null;
      const entries = snapshot?.recipes.filter(recipe => (recipe.local ? 'local' : recipe.providerType) === key);
      if (!entries?.length) return null;
      return <div key={key} className="mt-3">
        <h4 className="mb-1 font-semibold text-slate-300">{title}</h4>
        {entries.map(recipe => {
          const current = recipe.installedVersion;
          const update = current && recipe.release && compareRecipeVersions(current, recipe.release.version) < 0;
          const Icon = getProviderIconComponent(recipe.iconName, recipe.local ? 'localllm' : recipe.providerId ?? runtimeProviderId(recipe.repository));
          const configure = recipe.local ? onOpenLocal && (() => onOpenLocal(recipe.repository)) : recipe.providerType === 'api' && onOpenApi
            ? () => onOpenApi(recipe.repository) : undefined;
          const canDownload = !develop && recipe.release && (!current || update);
          return <div key={recipe.repository} className="mt-1.5">
            <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-black/30 px-2 py-2">
              <span className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300"><Icon className="h-3.5 w-3.5" /></span>
              <span title={recipe.repository} className="flex min-w-0 grow flex-wrap items-center gap-1.5">
                <span className="break-words font-semibold text-slate-200">{recipe.title || recipe.repository}</span>
                <span className={badgeClass + ' border-slate-500/30 bg-slate-500/10 text-slate-300'}>{recipe.providerType === 'webview' ? 'WebView' : recipe.providerType.toUpperCase()}</span>
              </span>
              {recipe.recommended && <span className={badgeClass + ' border-amber-500/30 bg-amber-500/10 text-amber-300'}><Star size={10} />Recommended</span>}
              {develop ? <span className={badgeClass + ' border-blue-500/30 text-blue-300'}>Develop</span>
                : current && !update && <span title={current} className={badgeClass + ' border-emerald-500/30 text-emerald-300'}><Check size={11} />Installed</span>}
              {canDownload && <button type="button" className={actionClass} disabled={!!busy} onClick={() => void run(recipe.repository)}>
                <Download size={12} />{busy === recipe.repository ? 'Downloading…' : update ? 'Update' : 'Download'}
              </button>}
              {current && configure && <button type="button" className={actionClass} onClick={configure}
                aria-label={'Configure ' + (recipe.title || recipe.repository)} title={'Configure ' + (recipe.title || recipe.repository)}><Settings2 size={14} /></button>}
            </div>
            {recipe.issue && <p className="mt-1 text-slate-400">{recipe.issue}</p>}
          </div>;
        })}
      </div>;
    })}
    </>}
  </section>;
}
