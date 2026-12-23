import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  RuntimeDetection,
  RuntimeOutputChunk,
  RuntimeRunStatus,
  RuntimeRunSummary,
  RuntimeTask,
} from '@agentic-ide/workspace-host';
import { api, errorCode, errorMessage } from '../api';
import type { DaemonNotification } from '@agentic-ide/workspace-host';
import { CloseIcon, PlayIcon, StopIcon } from './Icons';

type RunStatusChip = {
  passed: 'ok';
  failed: 'error';
  cancelled: 'muted';
  'timed-out': 'warning';
  running: 'accent';
}[RuntimeRunStatus];

function statusChipClass(status: RuntimeRunStatus): string {
  const map: Record<RuntimeRunStatus, string> = {
    passed: 'status-ok',
    failed: 'status-error',
    cancelled: 'status-muted',
    'timed-out': 'status-warning',
    running: 'status-running',
  };
  return map[status] ?? 'status-muted';
}

function statusLabel(status: RuntimeRunStatus): string {
  const map: Record<RuntimeRunStatus, string> = {
    passed: 'Passed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    'timed-out': 'Timed out',
    running: 'Running',
  };
  return map[status] ?? status;
}

export function RuntimePanel({
  projectId,
  onToast,
}: {
  projectId: string | null;
  onToast: (kind: 'info' | 'success' | 'error', message: string) => void;
}) {
  const [detection, setDetection] = useState<RuntimeDetection | null>(null);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [runs, setRuns] = useState<RuntimeRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [output, setOutput] = useState<RuntimeOutputChunk[]>([]);
  const [afterSeq, setAfterSeq] = useState(0);
  const [runningTask, setRunningTask] = useState<RuntimeTask | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const selectedRun = useMemo(
    () => runs.find((run) => run.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const [detected, listed] = await Promise.all([
        api.request('runtime.detect', { projectId }),
        api.request('runtime.runs', { projectId }),
      ]);
      setDetection(detected as RuntimeDetection);
      setDetectError(null);
      setRuns((listed as { runs: RuntimeRunSummary[] }).runs);
    } catch (cause) {
      setDetectError(errorMessage(cause));
    }
  }, [projectId]);

  useEffect(() => {
    if (!projectId) {
      setDetection(null);
      setDetectError(null);
      setRuns([]);
      setSelectedRunId(null);
      setOutput([]);
      setAfterSeq(0);
      return;
    }
    void refresh();
    const unsub = api.onNotification((notification: DaemonNotification) => {
      if (notification.type !== 'runtime' || notification.projectId !== projectId) return;
      setRuns((previous) => {
        const next = [...previous];
        const index = next.findIndex((run) => run.runId === notification.run.runId);
        if (index === -1) next.push(notification.run);
        else next[index] = notification.run;
        return next;
      });
      if (selectedRunId === notification.run.runId && notification.chunks.length > 0) {
        setOutput((previous) => [...previous, ...notification.chunks]);
        setAfterSeq((value) => value + notification.chunks.length);
      }
    });
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, refresh]);

  const loadRunOutput = useCallback(
    async (runId: string) => {
      if (!projectId) return;
      setOutput([]);
      setAfterSeq(0);
      try {
        const { run, chunks } = await api.request('runtime.output', {
          projectId,
          runId,
          afterSeq: 0,
        });
        // Only apply if this run is still the selected one.
        if (runId === selectedRunId) {
          setOutput(chunks);
          setAfterSeq(chunks.length ? chunks[chunks.length - 1]!.seq + 1 : 0);
        }
      } catch {
        // Best-effort; live updates still flow through notifications.
      }
    },
    [projectId, selectedRunId],
  );

  // Backfill stored output when a run is selected, so the output console shows
  // its full history even if it finished before it was opened.
  useEffect(() => {
    if (!projectId || !selectedRunId) return;
    void loadRunOutput(selectedRunId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, selectedRunId, loadRunOutput]);

  const handleRun = useCallback(
    async (task: RuntimeTask) => {
      if (!projectId) return;
      setRunError(null);
      setRunningTask(task);
      try {
        const { run } = await api.request('runtime.run', { projectId, taskId: task.id });
        setSelectedRunId(run.runId);
        void loadRunOutput(run.runId);
      } catch (cause) {
        const code = errorCode(cause);
        const message = errorMessage(cause);
        setRunError(code === 'CONFLICT' ? 'A task is already running for this project.' : message);
        onToast(code === 'CONFLICT' ? 'error' : 'error', `Could not start ${task.label}: ${message}`);
      } finally {
        setRunningTask(null);
      }
    },
    [projectId, onToast, loadRunOutput],
  );

  const handleCancel = useCallback(async () => {
    if (!selectedRunId || !projectId) return;
    try {
      await api.request('runtime.cancel', { projectId, runId: selectedRunId });
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [projectId, selectedRunId, onToast]);

  const handleCopy = useCallback(() => {
    if (output.length === 0) return;
    void api.copyText(output.map((chunk) => chunk.text).join(''));
    onToast('success', 'Output copied to clipboard');
  }, [output, onToast]);

  const handleClear = useCallback(() => {
    setOutput([]);
    setAfterSeq(0);
  }, []);

  const activeRun = useMemo(
    () => runs.find((run) => run.status === 'running') ?? null,
    [runs],
  );

  return (
    <section className="runtime-panel">
      <header className="runtime-panel-header">
        <div className="runtime-panel-title">
          <span className="brand-orb small" />
          <span>Runtime</span>
        </div>
        <button type="button" className="icon-btn" aria-label="Close runtime panel">
          <CloseIcon size={16} />
        </button>
      </header>

      <div className="runtime-panel-body">
        {!projectId ? (
          <div className="empty-hint">Open a project to detect and run its tasks.</div>
        ) : !detection ? (
          <div className="empty-hint">Detecting project runtime…</div>
        ) : detectError ? (
          <div className="callout danger">
            <span>Could not detect project runtime: {detectError}</span>
          </div>
        ) : (
          <>
            <div className="runtime-detection">
              <div className="runtime-meta">
                <span className="runtime-label">Kind</span>
                <span>{detection.kinds.join(', ')}</span>
              </div>
              {detection.packageManager && (
                <div className="runtime-meta">
                  <span className="runtime-label">Package manager</span>
                  <span>
                    {detection.packageManager}
                    {!detection.packageManagerAvailable ? ' (not on PATH)' : ''}
                  </span>
                </div>
              )}
              {detection.packageName && (
                <div className="runtime-meta">
                  <span className="runtime-label">Package</span>
                  <span>{detection.packageName}</span>
                </div>
              )}
              <button
                type="button"
                className="btn tiny ghost"
                onClick={() => void refresh()}
                title="Refresh detection"
              >
                <span className="btn-text">Refresh</span>
              </button>
            </div>

            {detection.warnings.length > 0 && (
              <div className="callout warning">
                <span>{detection.warnings.join(' ')}</span>
              </div>
            )}

            <div className="runtime-tasks">
              <div className="runtime-tasks-header">
                <span className="runtime-tasks-title">Tasks</span>
                {runError && (
                  <span className="runtime-run-error">{runError}</span>
                )}
              </div>
              <ul className="runtime-task-list">
                {detection.tasks.length === 0 ? (
                  <li className="runtime-task-empty">No runnable tasks detected.</li>
                ) : (
                  detection.tasks.map((task) => (
                    <li key={task.id} className="runtime-task-row">
                      <div className="runtime-task-main">
                        <span className="runtime-task-name">{task.label}</span>
                        <span className={`runtime-task-chip chip-${task.category}`}>{task.category}</span>
                        <span className="runtime-task-command">{task.display}</span>
                        {!task.available && <span className="runtime-task-unavailable">{task.reason}</span>}
                      </div>
                      <div className="runtime-task-actions">
                        {runningTask?.id === task.id ? (
                          <button
                            type="button"
                            className="btn tiny ghost disabled"
                            disabled
                            title="Already running"
                          >
                            <span className="btn-text">Running</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn tiny"
                            onClick={() => void handleRun(task)}
                            disabled={!task.available || activeRun !== null}
                            title={!task.available ? task.reason : activeRun ? 'Another task is running' : `Run ${task.display}`}
                          >
                            <span className="btn-text">Run</span>
                          </button>
                        )}
                      </div>
                    </li>
                  ))
                )}
              </ul>
            </div>

            <div className="runtime-divider" />

            <div className="runtime-runs">
              <div className="runtime-runs-header">
                <span className="runtime-runs-title">Runs</span>
                <button
                  type="button"
                  className="btn tiny ghost"
                  onClick={handleClear}
                  disabled={output.length === 0}
                  title="Clear output"
                >
                  <span className="btn-text">Clear</span>
                </button>
              </div>
              <ul className="runtime-run-list">
                {runs.length === 0 ? (
                  <li className="runtime-run-empty">No runs yet.</li>
                ) : (
                  runs.map((run) => (
                    <li
                      key={run.runId}
                      className={`runtime-run-row${selectedRunId === run.runId ? ' selected' : ''}${
                        run.status === 'running' ? ' running' : ''
                      }`}
                      onClick={() => {
                        setSelectedRunId(run.runId);
                        void loadRunOutput(run.runId);
                      }}
                    >
                      <div className="runtime-run-main">
                        <span className="runtime-run-name">{run.label}</span>
                        <span className={`runtime-run-chip ${statusChipClass(run.status)}`}>{statusLabel(run.status)}</span>
                        <span className="runtime-run-command">{run.display}</span>
                        {run.durationMs !== null && <span className="runtime-run-duration">{formatDuration(run.durationMs)}</span>}
                      </div>
                      <div className="runtime-run-actions">
                        {run.status === 'running' ? (
                          <button type="button" className="btn tiny ghost" onClick={handleCancel} title="Cancel">
                            <StopIcon size={13} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn tiny ghost"
                            onClick={() => void handleCopy()}
                            title="Copy output"
                          >
                            Copy
                          </button>
                        )}
                      </div>
                    </li>
                  ))
                )}
              </ul>
            </div>

            {selectedRun ? (
              <div className="runtime-output">
                <div className="runtime-output-header">
                  <span className="runtime-output-title">{selectedRun.label}</span>
                  <span className={`runtime-output-chip ${statusChipClass(selectedRun.status)}`}>{statusLabel(selectedRun.status)}</span>
                  {selectedRun.exitCode !== null && (
                    <span className="runtime-output-exit">exit {selectedRun.exitCode}</span>
                  )}
                  {selectedRun.signal && <span className="runtime-output-exit">signal {selectedRun.signal}</span>}
                </div>
                <pre className="runtime-output-body">
                  <code>
                    {output.map((chunk) => chunk.text).join('')}
                    {selectedRun.truncated && output.length > 0 ? '\n[output truncated]' : ''}
                  </code>
                </pre>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null) return '—';
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(1)} s`;
}
