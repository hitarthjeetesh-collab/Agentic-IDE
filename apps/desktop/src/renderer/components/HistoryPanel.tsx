import { useCallback, useEffect, useState } from 'react';
import {
  api,
  errorMessage,
  type DiffResult,
  type HistoryEntry,
  type SnapshotInfo,
} from '../api';
import { DiffIcon, HistoryIcon, PlusIcon, RefreshIcon } from './Icons';

export interface DiffRequest {
  title: string;
  result: DiffResult;
}

export interface HistoryPanelProps {
  projectId: string | null;
  refreshKey: number;
  onOpenDiff: (request: DiffRequest) => void;
  onToast: (kind: 'info' | 'success' | 'error', message: string) => void;
}

function shortId(id: string | null): string {
  if (!id) return 'base';
  return id.slice(0, 7);
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = Date.now();
  const diff = now - date.getTime();
  if (diff >= 0 && diff < 60_000) return 'just now';
  if (diff >= 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff >= 0 && diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function HistoryPanel({ projectId, refreshKey, onOpenDiff, onToast }: HistoryPanelProps) {
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [snapshots, setSnapshots] = useState<SnapshotInfo[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [snapshotLabel, setSnapshotLabel] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (!projectId) {
      setHistory([]);
      setSnapshots([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [historyResult, snapshotResult] = await Promise.all([
        api.request('history.log', { projectId, stream: 'history', limit: 100 }),
        api.request('history.log', { projectId, stream: 'snapshots', limit: 100 }),
      ]);
      setHistory(historyResult.entries);
      setSnapshots(
        snapshotResult.entries.map((entry) => ({
          id: entry.id,
          tree: entry.tree,
          parent: entry.parent,
          label: entry.message,
          createdAt: entry.timestamp,
        })),
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setSelected([]);
    void reload();
  }, [reload, refreshKey]);

  const toggleSelected = (id: string) => {
    setSelected((previous) => {
      if (previous.includes(id)) return previous.filter((value) => value !== id);
      if (previous.length >= 2) return [previous[1]!, id];
      return [...previous, id];
    });
  };

  const compareSelected = async () => {
    if (!projectId || selected.length !== 2) return;
    const entries = selected
      .map((id) => history.find((entry) => entry.id === id))
      .filter((entry): entry is HistoryEntry => Boolean(entry));
    if (entries.length !== 2) return;
    const ordered = [...entries].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const from = ordered[0]!;
    const to = ordered[1]!;
    setBusy(true);
    try {
      const result = await api.request('history.diff', { projectId, from: from.id, to: to.id });
      onOpenDiff({ title: `${shortId(from.id)} → ${shortId(to.id)}`, result });
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const diffFromParent = async (entry: HistoryEntry) => {
    if (!projectId || !entry.parent) return;
    setBusy(true);
    try {
      const result = await api.request('history.diff', {
        projectId,
        from: entry.parent,
        to: entry.id,
      });
      onOpenDiff({ title: `${shortId(entry.parent)} → ${shortId(entry.id)}`, result });
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const createSnapshot = async () => {
    if (!projectId) return;
    const label = snapshotLabel.trim();
    if (!label) return;
    setBusy(true);
    try {
      await api.request('history.snapshot', { projectId, label });
      setSnapshotLabel('');
      onToast('success', `Snapshot “${label}” created`);
      await reload();
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const compareSnapshot = async (snapshot: SnapshotInfo) => {
    if (!projectId) return;
    const latest = history[0];
    if (!latest) return;
    setBusy(true);
    try {
      const result = await api.request('history.diff', {
        projectId,
        from: snapshot.id,
        to: latest.id,
      });
      onOpenDiff({ title: `Snapshot “${snapshot.label}” → latest saved state`, result });
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span className="sidebar-title">
          <HistoryIcon size={14} />
          History
        </span>
        <div className="sidebar-actions">
          <button type="button" className="icon-btn" onClick={() => void reload()} title="Refresh history" disabled={!projectId}>
            <RefreshIcon size={14} />
          </button>
        </div>
      </div>

      {!projectId ? (
        <div className="empty-state-small">
          <p>Open a project to see saves, AI changes and snapshots.</p>
        </div>
      ) : (
        <div className="history-scroll scroll-area">
          {error ? <div className="callout danger">{error}</div> : null}
          {loading && history.length === 0 ? <div className="empty-state-small">Loading history…</div> : null}

          <div className="history-compare-bar">
            <span className="section-label">Compare</span>
            <div className="history-compare-actions">
              <span className="muted-text">
                {selected.length === 0
                  ? 'Select two entries below'
                  : selected.length === 1
                    ? `${shortId(selected[0]!)} selected — choose another`
                    : `${shortId(selected[0]!)} vs ${shortId(selected[1]!)}`}
              </span>
              {selected.length > 0 ? (
                <button type="button" className="btn tiny ghost" onClick={() => setSelected([])} disabled={busy}>
                  Clear
                </button>
              ) : null}
              <button
                type="button"
                className="btn tiny primary"
                onClick={() => void compareSelected()}
                disabled={selected.length !== 2 || busy}
              >
                <DiffIcon size={13} />
                Diff
              </button>
            </div>
          </div>

          <div className="history-list">
            {history.length === 0 && !loading ? (
              <div className="empty-state-small">No history yet. Save a file or create a snapshot.</div>
            ) : (
              history.map((entry) => {
                const order = selected.indexOf(entry.id);
                return (
                  <div key={entry.id} className={`history-row${order !== -1 ? ' selected' : ''}`}>
                    <button
                      type="button"
                      className={`history-select${order !== -1 ? ' on' : ''}`}
                      onClick={() => toggleSelected(entry.id)}
                      title={order === -1 ? 'Select for comparison' : `Selected (${order + 1})`}
                    >
                      {order !== -1 ? (order === 0 ? 'A' : 'B') : null}
                    </button>
                    <div className="history-main">
                      <div className="history-message">{entry.message}</div>
                      <div className="history-meta">
                        <span className={`kind-badge kind-${entry.kind}`}>{entry.kind.replace('-', ' ')}</span>
                        <span>{shortId(entry.id)}</span>
                        <span>{formatTime(entry.timestamp)}</span>
                      </div>
                      {entry.files.length > 0 ? (
                        <div className="history-files" title={entry.files.join('\n')}>
                          {entry.files.slice(0, 2).join(', ')}
                          {entry.files.length > 2 ? ` +${entry.files.length - 2}` : ''}
                        </div>
                      ) : null}
                    </div>
                    {entry.parent ? (
                      <button
                        type="button"
                        className="icon-btn subtle"
                        title="Diff from previous entry"
                        onClick={() => void diffFromParent(entry)}
                        disabled={busy}
                      >
                        <DiffIcon size={13} />
                      </button>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <div className="snapshot-section">
            <div className="section-label">Snapshots</div>
            <div className="snapshot-create">
              <input
                className="input"
                placeholder="Snapshot label"
                value={snapshotLabel}
                onChange={(event) => setSnapshotLabel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void createSnapshot();
                }}
                maxLength={200}
              />
              <button
                type="button"
                className="btn primary"
                onClick={() => void createSnapshot()}
                disabled={!snapshotLabel.trim() || busy}
              >
                <PlusIcon size={13} />
                Create
              </button>
            </div>
            {snapshots.length === 0 ? (
              <div className="empty-state-small">Snapshots capture the current project state for later diffing.</div>
            ) : (
              <div className="snapshot-list">
                {snapshots.map((snapshot) => (
                  <div key={snapshot.id} className="snapshot-row">
                    <div className="snapshot-main">
                      <div className="history-message">{snapshot.label}</div>
                      <div className="history-meta">
                        <span>{shortId(snapshot.id)}</span>
                        <span>{formatTime(snapshot.createdAt)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      onClick={() => void compareSnapshot(snapshot)}
                      disabled={!history[0] || busy}
                      title={history[0] ? 'Compare this snapshot with the latest history entry' : 'No history to compare'}
                    >
                      <DiffIcon size={12} />
                      vs latest
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
