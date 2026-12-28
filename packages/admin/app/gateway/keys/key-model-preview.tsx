import { useTranslations } from 'next-intl';

export type AccessGroup = { id: string; name: string; enabled: boolean; authorized: boolean; model_ids: string[] };

type Props = {
  groups: AccessGroup[];
  form: { groupId: string; mode: 'all' | 'allowlist' | 'denylist'; modelIds: string };
};

export function KeyModelPreview({ groups, form }: Props) {
  const t = useTranslations('keysPage');
  const group = groups.find(item => item.authorized && item.id === form.groupId);
  if (!group) return null;
  const models = new Set(group.model_ids);
  const selected = new Set(form.modelIds.split(/[\s,]+/).filter(Boolean));
  const missing = [...selected].filter(id => !models.has(id));
  const allowed = [...models].filter(id => form.mode === 'all' || selected.has(id) === (form.mode === 'allowlist'));
  return (
    <div className="space-y-1 break-words text-xs text-gray-700" aria-live="polite">
      <details>
        <summary className="cursor-pointer">{t('modelPreview', { total: models.size, allowed: allowed.length })}</summary>
        <ul className="max-h-32 overflow-y-auto">{allowed.map(id => <li key={id}>{id}</li>)}</ul>
      </details>
      {!allowed.length && <p className="text-amber-800">{t('noModels')}</p>}
      {missing.map(id => <p key={id} className="text-amber-800">{id} · {t('modelUnavailable')}</p>)}
    </div>
  );
}
