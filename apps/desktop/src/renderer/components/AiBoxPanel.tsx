import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DiscoveredBackend,
} from '@agentic-ide/contracts';
import { api, errorCode, errorMessage } from '../api';
import { CloseIcon, PlayIcon, StopIcon, CopyIcon } from './Icons';

export function AiBoxPanel({
  onClose,
  onToast,
  projectId,
}: {
  onClose: () => void;
  onToast: (kind: 'info' | 'success' | 'error', message: string) => void;
  projectId: string | null;
}) {
  const [status, setStatus] = useState<any>(null);
  const [pendingPairing, setPendingPairing] = useState<any>(null);
  const [installInFlight, setInstallInFlight] = useState(false);
  const [manualHost, setManualHost] = useState('');
  const [manualPort, setManualPort] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [installProgress, setInstallProgress] = useState({ bytesSent: 0, totalBytes: 0, state: 'idle' as 'idle' | 'uploading' | 'verifying' | 'complete' | 'error', message: '' });

  useEffect(() => {
    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), 5000);
    return () => clearInterval(timer);
  }, [projectId]);

  const refreshStatus = useCallback(async () => {
    if (!projectId) return;
    try {
      const status = await api.request('host.status', {});
      setStatus(status);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [projectId]);

  const handlePairingBegin = useCallback(async () => {
    if (!projectId) return;
    try {
      const result = await api.request('pairing.begin', { backendId: status?.backends.trusted[0]?.backendId || '' });
      setPendingPairing(result);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [projectId, status?.backends.trusted[0]?.backendId]);

  const handlePairingConfirm = useCallback(async () => {
    if (!projectId || !pendingPairing) return;
    try {
      await api.request('pairing.confirm', { pairingId: pendingPairing.pairingId, code: pairingCode });
      setPendingPairing(null);
      setPairingCode('');
      setError(null);
      await refreshStatus();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [projectId, pendingPairing, pairingCode]);

  const handleInstall = useCallback(async () => {
    if (!projectId) return;
    try {
      const result = await api.request('bootstrap.install', {
        projectId,
        version: '0.1.0',
        artifactPath: '/home/hitarth/Agentic-IDE/apps/backend/dist/artifacts/agentic-backend-0.1.0.tar.gz',
      });
      setInstallInFlight(true);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [projectId]);

  return (
    <section className="ai-box-panel">
      <header className="ai-box-panel-header">
        <div className="ai-box-panel-title">
          <span className="brand-orb small" />
          <span>AI Box</span>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="Close panel">
          <CloseIcon size={16} />
        </button>
      </header>

      <div className="ai-box-panel-body">
        {!status ? (
          <div className="ai-box-loading">Connecting to AI Box…</div>
        ) : (
          <>
            <div className="ai-box-status">
              <h3>AI Box</h3>
              <p>{status.connection.state === 'online' ? 'Connected' : 'Connecting…'}</p>
            </div>

            {status.connection.state === 'online' && status.connection.mode === 'bootstrap' ? (
              <div className="ai-box-setup">
                <h3>Finish setting up this AI Box</h3>
                <p>
                  The AI Box is paired but needs its backend installed. Choose a backend bundle to install.
                </p>
                <div className="install-section">
                  <label>Bundle version</label>
                  <input type="text" value="0.1.0" readOnly />
                  <label>Backend bundle (.tar.gz)</label>
                  <input type="file" id="artifact-path" />
                  <button onClick={handleInstall}>Install backend on AI Box</button>
                </div>
                {installProgress.state !== 'idle' && (
                  <div className="install-progress">
                    <p>{installProgress.state}: {installProgress.message}</p>
                    <div className="progress-bar">
                      <div className="progress-fill" style={{ width: `${installProgress.progress}%` }} />
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="ai-box-connected">
                <h3>Connected — AI backend running</h3>
                <p>The AI Box backend is running and ready for AI features.</p>
              </div>
            )}

            <div className="ai-box-trusted-desktops">
              <h3>Trusted desktops on this AI Box</h3>
              {status.backends.trusted.map((device: any) => (
                <div key={device.deviceId} className="trusted-desktop">
                  <span>{device.name}</span>
                  {device.current && <span> (This desktop)</span>}
                  <span>{device.deviceId}</span>
                </div>
              ))}
            </div>

            <div className="ai-box-actions">
              <button type="button" className="btn primary" onClick={() => handlePairingBegin()}>
                Open pairing window
              </button>
              <p>New desktops need this short-lived code in addition to their own device key.</p>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
