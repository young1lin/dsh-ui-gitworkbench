import { useId, useState, type ReactNode } from 'react'
import type { Translate } from './git-workbench-types.ts'
import { formatSessionName, SESSION_NAME_PRESETS, sessionNameCounts } from './session-name-format.ts'
import { saveSessionNamePattern, useSessionNamePattern } from './use-session-name-pattern.ts'
import css from './GitWorkbenchPanel.module.css'

const sampleName = 'feature/sample-long-branch-name'

export function SessionNameSettings({ t }: { t: Translate }): ReactNode {
  const saved = useSessionNamePattern()
  const [draft, setDraft] = useState<string | null>(null)
  const inputId = useId()
  const hintId = useId()
  const pattern = draft ?? saved
  const counts = sessionNameCounts(pattern)
  const applied = pattern === saved
  const presets = [
    { label: t('sessionNameKeepStart'), value: SESSION_NAME_PRESETS.keepStart },
    { label: t('sessionNameKeepBoth'), value: SESSION_NAME_PRESETS.keepBoth },
    { label: t('sessionNameKeepEnd'), value: SESSION_NAME_PRESETS.keepEnd },
  ]
  return <form className={css.themeGroup} onSubmit={event => {
    event.preventDefault()
    if (counts === null || applied) return
    saveSessionNamePattern(pattern)
    setDraft(null)
  }}>
    <label className={css.themeLabel} htmlFor={inputId}>{t('sessionNamePattern')}</label>
    <div className={css.scopeRow} role="group" aria-label={t('sessionNamePattern')}>
      {presets.map(({ label, value }) => <button key={value} type="button" aria-pressed={pattern === value}
        className={pattern === value ? `${css.scopeBtn} ${css.scopeBtnActive}` : css.scopeBtn}
        onClick={() => setDraft(value)}>{label}</button>)}
    </div>
    <input id={inputId} className={`${css.refSearch} ${css.sessionNamePattern}`} spellCheck={false} autoComplete="off"
      maxLength={64} value={pattern} aria-describedby={hintId} aria-invalid={counts === null}
      onChange={event => setDraft(event.target.value)} />
    <span id={hintId} className={counts === null ? css.sessionNameError : css.scopeHint}>
      {t(counts === null ? 'sessionNamePatternInvalid' : 'sessionNamePatternHint')}
    </span>
    <div className={css.themeRowSplit}>
      {counts === null ? <span /> : <code className={css.sessionNameExample} title={sampleName}>{formatSessionName(sampleName, counts)}</code>}
      <button type="submit" className={`${css.miniBtn} ${css.miniBtnPrimary}`} disabled={counts === null || applied}>
        {t(applied ? 'sessionNameApplied' : 'sessionNameApply')}
      </button>
    </div>
  </form>
}
