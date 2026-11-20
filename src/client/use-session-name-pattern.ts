import { useSyncExternalStore } from 'react'
import { DEFAULT_SESSION_NAME_PATTERN, sessionNameCounts } from './session-name-format.ts'

const key = 'dsh-ui-gitworkbench:session-name-pattern'
const listeners = new Set<() => void>()
let pattern: string | undefined

function readPattern(): string {
  try {
    const stored = localStorage.getItem(key)
    if (stored !== null && sessionNameCounts(stored) !== null) return stored
  } catch {
    // The preference still works in memory when storage is unavailable.
  }
  return DEFAULT_SESSION_NAME_PATTERN
}

function publish(next: string): void {
  if (pattern === next) return
  pattern = next
  for (const listener of listeners) listener()
}

function onStorage(event: StorageEvent): void {
  if (event.key === key || event.key === null) publish(readPattern())
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) window.removeEventListener('storage', onStorage)
  }
}

function snapshot(): string {
  return pattern ??= readPattern()
}

export function saveSessionNamePattern(next: string): void {
  if (sessionNameCounts(next) === null) return
  try { localStorage.setItem(key, next) } catch { /* Keep the in-memory value. */ }
  publish(next)
}

export function useSessionNamePattern(): string {
  return useSyncExternalStore(subscribe, snapshot, () => DEFAULT_SESSION_NAME_PATTERN)
}
