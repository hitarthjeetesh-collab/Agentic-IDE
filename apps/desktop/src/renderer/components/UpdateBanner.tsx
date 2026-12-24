import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage, type UpdateStatus } from '../api';
import { AlertIcon, CheckIcon, CloseIcon, RefreshIcon, SparkIcon } from './Icons';

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const IN_PROGRESS_STATES = new Set([
  'downloading',
  'verifying',
  'staging',
  'installing',
  'health-checking',
  'activating',
]);

const CANCELLABLE_PHASES = new Set(['downloading', 'verifying', 'staging']);

/**
 * Non-intrusive update strip. It appears only when an update is available,
 * while one is installing, when a restart is needed, or when the updater has
 * restored the previous version after a failure.
 */
export function UpdateBanner() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState<'install' | 'cancel' | 'retry' | 'restart' | 'dismiss' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .request('updates.status', {})
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => undefined);
    const unsubscribe = api.onNotification((notification) => {
      if (notification.type === 'update') setStatus(notification.status);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const install = useCallback(async (version?: string) => {
    setBusy('install');
    setActionError(null);
    try {
      const next = await api.request('updates.install', version ? { version } : {});
      setStatus(next);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }, []);

  const cancel = useCallback(async () => {
    setBusy('cancel');
    setActionError(null);
    try {
      setStatus(await api.request('updates.cancel', {}));
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }, []);

  const retry = useCallback(async () => {
    setBusy('retry');
    setActionError(null);
    try {
      let current = status;
      if (!current || !current.available) {
        current = await api.request('updates.check', {});
        setStatus(current);
      }
      if (!current?.available) {
        setActionError(current?.lastCheckError ?? 'No update is currently available to retry.');
        return;
      }
      const next = await api.request('updates.install', { version: current.available.version });
      setStatus(next);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }, [status]);

  const restart = useCallback(async () => {
    const version = status?.ready?.version;
    setBusy('restart');
    setActionError(null);
    try {
      const result = await api.restartForUpdate(version);
      if (!result.ok) {
        setActionError(result.error ?? 'Could not restart into the update.');
        setBusy(null);
      }
    } catch (error) {
      setActionError(errorMessage(error));
      setBusy(null);
    }
  }, [status]);

  const dismiss = useCallback(async (version: string) => {
    setBusy('dismiss');
    setActionError(null);
    try {
      setStatus(await api.request('updates.dismiss', { version }));
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }, []);

  if (!status) return null;
  const { ready, failure, available, progress } = status;

  if (ready) {
    return (
      <div className="update-strip update-strip-ready" role="status">
        <CheckIcon size={15} />
        <div className="update-strip-text">
          <strong>Update installed</strong>
          <span>
            Agentic IDE {ready.version} is ready. Restart to finish updating from {ready.previousVersion}.
          </span>
        </div>
        {actionError ? <span className="update-strip-error">{actionError}</span> : null}
        <button type="button" className="btn primary tiny" onClick={() => void restart()} disabled={busy !== null}>
          {busy === 'restart' ? 'Restarting…' : 'Restart now'}
        </button>
      </div>
    );
  }

  if (IN_PROGRESS_STATES.has(status.state)) {
    const phase = progress?.phase ?? status.state;
    const percent = progress?.percent;
    const cancellable = CANCELLABLE_PHASES.has(phase);
    return (
      <div className="update-strip update-strip-progress" role="status">
        <RefreshIcon size={15} className="update-strip-spin" />
        <div className="update-strip-text">
          <strong>
            {status.state === 'health-checking'
              ? 'Checking the new version'
              : status.state === 'verifying'
                ? 'Verifying update'
                : status.state === 'activating'
                  ? 'Activating update'
                  : 'Installing update'}
            {available ? ` ${available.version}` : ''}
          </strong>
          <span>{progress?.message ?? 'Preparing update…'}</span>
          <div className="update-progress-track" aria-label="Update progress">
            <div
              className={`update-progress-fill${percent === undefined ? ' indeterminate' : ''}`}
              style={percent === undefined ? undefined : { width: `${percent}%` }}
            />
          </div>
        </div>
        {percent !== undefined ? <span className="update-strip-percent">{percent}%</span> : null}
        {actionError ? <span className="update-strip-error">{actionError}</span> : null}
        {cancellable ? (
          <button type="button" className="btn tiny ghost" onClick={() => void cancel()} disabled={busy !== null}>
            Cancel
          </button>
        ) : null}
      </div>
    );
  }

  if (failure) {
    return (
      <div className="update-strip update-strip-failed" role="alert">
        <AlertIcon size={15} />
        <div className="update-strip-text">
          <span className="update-strip-failure-message">{failure.message}</span>
          <details className="update-strip-details">
            <summary>Details &amp; diagnostics</summary>
            <div>
              {failure.code} · {failure.stage}
              {failure.attemptedVersion
                ? ` · attempted ${failure.attemptedVersion} from ${failure.previousVersion}`
                : ` · restored ${failure.previousVersion}`}
            </div>
            <div>{failure.detail}</div>
            <div className="update-strip-diagnostics">Diagnostics: {failure.diagnosticsPath}</div>
          </details>
          {actionError ? <span className="update-strip-error">{actionError}</span> : null}
        </div>
        <button type="button" className="btn tiny primary" onClick={() => void retry()} disabled={busy !== null}>
          {busy === 'retry' ? 'Trying again…' : 'Try again'}
        </button>
      </div>
    );
  }

  if (available && status.dismissedVersion !== available.version) {
    return (
      <div className="update-strip" role="status">
        <SparkIcon size={15} />
        <div className="update-strip-text">
          <strong>Update Available</strong>
          <span>
            Agentic IDE {available.version} is available (you have {status.currentVersion}) ·{' '}
            {formatBytes(available.packageSize)} · from the connected AI Box
          </span>
          <details className="update-strip-details">
            <summary>Release notes</summary>
            <div>{available.notes || 'No release notes provided.'}</div>
            <div>Released {new Date(available.releasedAt).toLocaleString()}</div>
          </details>
          {actionError || status.lastCheckError ? (
            <span className="update-strip-error">{actionError ?? status.lastCheckError}</span>
          ) : null}
        </div>
        <button
          type="button"
          className="btn primary tiny"
          onClick={() => void install(available.version)}
          disabled={busy !== null}
        >
          {busy === 'install' ? 'Starting…' : 'Install update'}
        </button>
        <button
          type="button"
          className="btn tiny ghost"
          onClick={() => void dismiss(available.version)}
          disabled={busy !== null}
          title="Not now"
        >
          <CloseIcon size={12} />
          Later
        </button>
      </div>
    );
  }

  return null;
}
