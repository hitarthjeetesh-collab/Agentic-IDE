import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  errorCode,
  errorMessage,
  parseDiscovered,
  type HostStatus,
  type TrustedBackendSummary,
  type TrustedDeviceInfo,
} from '../api';
import {
  AlertIcon,
  BoxIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  LinkIcon,
  RefreshIcon,
  ShieldIcon,
  SparkIcon,
  TrashIcon,
  UploadIcon,
} from './Icons';

export interface AiBoxPanelProps {
  status: HostStatus;
  onClose: () => void;
  onRefresh: (status?: HostStatus) => void;
  onToast: (kind: 'info' | 'success' | 'error', message: string) => void;
}

interface PairingWindow {
  code: string;
  expiresAt: string;
}

interface InstallProgress {
  state: 'uploading' | 'verifying' | 'complete' | 'error';
  bytesSent: number;
  totalBytes: number;
  message?: string;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
}

function secondsRemaining(expiresAt: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
}

function formatCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function modeLabel(mode: 'bootstrap' | 'backend' | null | undefined): string {
  if (mode === 'bootstrap') return 'Paired — backend not installed';
  if (mode === 'backend') return 'Connected — AI backend running';
  return 'Not connected';
}

export function AiBoxPanel({ status, onClose, onRefresh, onToast }: AiBoxPanelProps) {
  const [now, setNow] = useState(() => Date.now());
  const [pendingCode, setPendingCode] = useState('');
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [devices, setDevices] = useState<TrustedDeviceInfo[] | null>(null);
  const [devicesMode, setDevicesMode] = useState<'bootstrap' | 'backend' | null>(null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [pairingWindow, setPairingWindow] = useState<PairingWindow | null>(null);
  const [copied, setCopied] = useState(false);
  const [manualHost, setManualHost] = useState('');
  const [manualPort, setManualPort] = useState('47821');
  const [artifactPath, setArtifactPath] = useState('');
  const [bundleVersion, setBundleVersion] = useState('0.1.0');
  const [installProgress, setInstallProgress] = useState<InstallProgress | null>(null);
  const [bundledBackend, setBundledBackend] = useState(false);

  const online = status.connection.state === 'online';
  const mode = status.connection.mode;
  const pending = status.backends.pendingPairing;
  const trustedById = useMemo(
    () => new Map(status.backends.trusted.map((backend) => [backend.backendId, backend])),
    [status.backends.trusted],
  );
  const activeBackend =
    status.backends.trusted.find((backend) => backend.backendId === status.connection.activeBackendId) ?? null;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api
      .appInfo()
      .then((info) => {
        if (cancelled || !info.bundledBackend) return;
        setBundledBackend(true);
        setArtifactPath((current) => current || info.bundledBackend!.path);
        setBundleVersion((current) => (current === '0.1.0' || !current ? info.bundledBackend!.version : current));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setPendingError(null);
    setPendingCode('');
  }, [pending?.pairingId]);

  useEffect(() => {
    return api.onNotification((notification) => {
      if (notification.type !== 'install') return;
      setInstallProgress({
        state: notification.state,
        bytesSent: notification.bytesSent,
        totalBytes: notification.totalBytes,
        ...(notification.message ? { message: notification.message } : {}),
      });
      if (notification.state === 'error') {
        onToast('error', notification.message ?? 'Backend installation failed');
      }
    });
  }, [onToast]);

  const loadDevices = useCallback(async () => {
    try {
      const result = await api.request('backends.devices', {});
      setDevices(result.devices);
      setDevicesMode(result.mode);
      setDevicesError(null);
    } catch (cause) {
      setDevices(null);
      setDevicesError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    if (!online) {
      setDevices(null);
      setDevicesError(null);
      setPairingWindow(null);
      setDevicesMode(null);
      return;
    }
    void loadDevices();
    const timer = window.setInterval(() => void loadDevices(), 5000);
    return () => window.clearInterval(timer);
  }, [
    online,
    mode,
    status.connection.activeBackendId,
    status.backends.trusted.length,
    loadDevices,
  ]);

  useEffect(() => {
    if (mode !== 'bootstrap') setInstallProgress(null);
  }, [mode]);

  useEffect(() => {
    if (!pairingWindow) return;
    if (secondsRemaining(pairingWindow.expiresAt, now) === 0) setPairingWindow(null);
  }, [pairingWindow, now]);

  const refreshDiscovery = async () => {
    setBusy('discovery');
    try {
      await api.request('discovery.refresh', {});
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const beginPairing = async (params: { backendId: string } | { host: string; port: number }) => {
    setBusy('pair');
    setPendingError(null);
    try {
      await api.request('pairing.begin', params);
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
      onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const beginManualPairing = () => {
    const host = manualHost.trim();
    const port = Number.parseInt(manualPort, 10);
    if (!host) {
      onToast('error', 'Enter the AI Box hostname or IP address.');
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      onToast('error', 'Enter a valid port between 1 and 65535.');
      return;
    }
    void beginPairing({ host, port });
  };

  const confirmPairing = async () => {
    if (!pending) return;
    if (!/^\d{8}$/.test(pendingCode)) {
      setPendingError('Enter the 8-digit pairing code.');
      return;
    }
    setBusy('confirm');
    setPendingError(null);
    try {
      const result = await api.request('pairing.confirm', { pairingId: pending.pairingId, code: pendingCode });
      setPendingCode('');
      onToast(
        'success',
        result.mode === 'bootstrap'
          ? `Paired with ${result.trusted.name}. Install its AI backend to finish setup.`
          : `Connected to ${result.trusted.name}.`,
      );
      onRefresh(result.status);
      void loadDevices();
    } catch (cause) {
      const code = errorCode(cause);
      if (code === 'PAIRING_CODE_INVALID') {
        setPendingError('That code is incorrect. Check the 8-digit code and try again.');
        setPendingCode('');
      } else {
        setPendingError(errorMessage(cause));
        onRefresh();
      }
    } finally {
      setBusy(null);
    }
  };

  const cancelPairing = async () => {
    if (!pending) return;
    setBusy('cancel');
    try {
      await api.request('pairing.cancel', { pairingId: pending.pairingId });
      setPendingError(null);
      setPendingCode('');
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const selectBackend = async (backendId: string) => {
    setBusy(`select-${backendId}`);
    try {
      await api.request('backends.select', { backendId });
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const forgetBackend = async (backend: TrustedBackendSummary) => {
    const confirmed = window.confirm(
      `Forget “${backend.name}” on this desktop?\n\nYou will need to pair with it again to reconnect. The AI Box keeps its own list of trusted desktops.`,
    );
    if (!confirmed) return;
    setBusy(`forget-${backend.backendId}`);
    try {
      await api.request('backends.forget', { backendId: backend.backendId });
      onToast('info', `Forgot ${backend.name} on this desktop.`);
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const openPairingWindow = async () => {
    setBusy('window');
    try {
      const result = await api.request('backends.openPairingWindow', {});
      setPairingWindow(result);
      setCopied(false);
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const copyCode = async (code: string) => {
    try {
      await api.copyText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      onToast('info', 'Select the code and copy it manually.');
    }
  };

  const revokeDevice = async (device: TrustedDeviceInfo) => {
    const confirmed = window.confirm(
      `Revoke “${device.name}” from this AI Box?\n\nThat desktop will be disconnected immediately and must pair again to reconnect.`,
    );
    if (!confirmed) return;
    setBusy(`revoke-${device.deviceId}`);
    try {
      const result = await api.request('backends.revokeDevice', { deviceId: device.deviceId });
      setDevices(result.devices);
      onToast(result.revoked ? 'success' : 'info', result.revoked ? `Revoked ${device.name}.` : 'Device was already revoked.');
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const chooseBundle = async () => {
    const file = await api.openFile();
    if (file) setArtifactPath(file);
  };

  const installBackend = async () => {
    if (!artifactPath) return;
    const version = bundleVersion.trim();
    if (!/^[0-9A-Za-z._-]+$/.test(version)) {
      onToast('error', 'Bundle version may only contain letters, numbers, dots, dashes and underscores.');
      return;
    }
    setBusy('install');
    setInstallProgress(null);
    try {
      await api.request('bootstrap.install', { version, artifactPath });
      onToast('success', 'Backend uploaded and verified. The AI Box is switching over to the backend…');
      onRefresh();
    } catch (cause) {
      onToast('error', errorMessage(cause));
      onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const pendingSeconds = pending ? secondsRemaining(pending.expiresAt, now) : 0;
  const windowSeconds = pairingWindow ? secondsRemaining(pairingWindow.expiresAt, now) : 0;
  const installing = installProgress?.state === 'uploading' || installProgress?.state === 'verifying';
  const installPercent =
    installProgress && installProgress.totalBytes > 0
      ? Math.min(100, Math.round((installProgress.bytesSent / installProgress.totalBytes) * 100))
      : 0;

  return (
    <aside className="ai-panel" aria-label="AI Box">
      <div className="ai-panel-header">
        <div className="ai-panel-title">
          <span className="brand-orb small" />
          <span>AI Box</span>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="Close AI Box panel">
          <CloseIcon size={16} />
        </button>
      </div>

      <div className="ai-panel-body scroll-area">
        {/* Current connection */}
        <section className="panel-card connection-card">
          <div className="connection-card-top">
            <div className={`status-dot state-${online ? mode ?? 'online' : status.connection.state}`} />
            <div className="connection-card-title">
              <div className="card-title">{activeBackend?.name ?? 'No AI Box connected'}</div>
              <div className="card-subtitle">
                {activeBackend ? modeLabel(status.connection.state === 'online' ? mode : null) : 'Working locally — editing stays available'}
              </div>
            </div>
          </div>
          {activeBackend ? (
            <div className="connection-details">
              <div className="detail-row">
                <span>AI Box ID</span>
                <code>{shortId(activeBackend.backendId)}</code>
              </div>
              <div className="detail-row">
                <span>Certificate</span>
                <code title={activeBackend.fingerprint}>{activeBackend.fingerprint.slice(0, 16)}…</code>
              </div>
              <div className="detail-row">
                <span>Address</span>
                <code>
                  {activeBackend.host}:{activeBackend.port}
                </code>
              </div>
              <div className="detail-row">
                <span>This desktop</span>
                <code title={status.device.id}>
                  {status.device.name} · {status.device.fingerprint}
                </code>
              </div>
            </div>
          ) : (
            <p className="card-text">
              Pair a headless AI Box on your network to enable AI features. Local editing, Git and project files always
              stay on this computer.
            </p>
          )}
          {status.connection.state === 'connecting' && status.connection.lastError ? (
            <div className="inline-note">Reconnecting automatically: {status.connection.lastError}</div>
          ) : null}
          {!online && activeBackend ? (
            <div className="callout subtle">
              <AlertIcon size={14} />
              <span>AI features are unavailable while offline. Editing, saves and history continue locally.</span>
            </div>
          ) : null}
        </section>

        {/* Pending pairing */}
        {pending ? (
          <section className="panel-card pairing-card">
            <div className="card-title row-icon">
              <ShieldIcon size={15} />
              Verify {pending.backend.name}
            </div>
            <div className="pairing-backend-meta">
              <code>{shortId(pending.backendId)}</code>
              <span className="fingerprint" title={pending.backend.fingerprint}>
                {pending.backend.fingerprint.slice(0, 16)}…
              </span>
            </div>
            <p className="card-text">
              {pending.source === 'setup-code'
                ? 'Enter the 8-digit setup code printed on the AI Box label. The code is verified without being sent over the network.'
                : 'Enter the 8-digit code shown in the IDE that is already paired with this AI Box.'}
            </p>
            <div className="code-entry-row">
              <input
                className="input code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="0000 0000"
                maxLength={9}
                autoFocus
                value={formatCode(pendingCode)}
                onChange={(event) => setPendingCode(event.target.value.replace(/\D/g, '').slice(0, 8))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void confirmPairing();
                }}
                disabled={busy !== null || pendingSeconds === 0}
              />
              <button
                type="button"
                className="btn primary"
                onClick={() => void confirmPairing()}
                disabled={busy !== null || pendingCode.length !== 8 || pendingSeconds === 0}
              >
                Pair
              </button>
            </div>
            {pendingError ? (
              <div className="callout danger">
                <AlertIcon size={14} />
                <span>{pendingError}</span>
              </div>
            ) : null}
            <div className="pairing-footer">
              <span className="muted-text">
                {pendingSeconds > 0 ? `Session expires in ${formatCountdown(pendingSeconds)}` : 'Pairing session expired'}
              </span>
              <button type="button" className="btn ghost" onClick={() => void cancelPairing()} disabled={busy !== null}>
                Cancel
              </button>
            </div>
          </section>
        ) : null}

        {/* Bootstrap installation */}
        {online && mode === 'bootstrap' && activeBackend ? (
          <section className="panel-card install-card">
            <div className="card-title row-icon">
              <SparkIcon size={15} />
              Finish setting up this AI Box
            </div>
            <p className="card-text">
              This desktop is securely paired. The AI Box is still running its minimal setup agent — choose an Agentic AI
              backend bundle to upload and install. Trust carries over automatically when it switches over.
            </p>
            <label className="field-label" htmlFor="bundle-version">
              Bundle version
            </label>
            <input
              id="bundle-version"
              className="input"
              value={bundleVersion}
              onChange={(event) => setBundleVersion(event.target.value)}
              placeholder="0.1.0"
              disabled={installing || busy === 'install'}
            />
            <label className="field-label">
              Backend bundle (.tar.gz){bundledBackend ? ' · built in' : ''}
            </label>
            <div className="artifact-row">
              <div className={`artifact-path${artifactPath ? '' : ' placeholder'}`} title={artifactPath || undefined}>
                {artifactPath || 'No bundle selected'}
              </div>
              <button type="button" className="btn ghost" onClick={() => void chooseBundle()} disabled={installing || busy === 'install'}>
                Choose…
              </button>
            </div>
            {installProgress ? (
              <div className="install-progress">
                <div className="progress-track">
                  <div
                    className={`progress-fill${installProgress.state === 'error' ? ' error' : ''}`}
                    style={{ width: `${installProgress.state === 'verifying' ? 100 : installPercent}%` }}
                  />
                </div>
                <div className="progress-text">
                  {installProgress.state === 'uploading' &&
                    `Uploading ${formatBytes(installProgress.bytesSent)} of ${formatBytes(installProgress.totalBytes)}`}
                  {installProgress.state === 'verifying' && 'Verifying checksum and unpacking on the AI Box…'}
                  {installProgress.state === 'complete' && 'Installed — starting the AI backend and reconnecting…'}
                  {installProgress.state === 'error' && (installProgress.message ?? 'Installation failed')}
                </div>
              </div>
            ) : null}
            <button
              type="button"
              className="btn primary wide"
              onClick={() => void installBackend()}
              disabled={!artifactPath || busy !== null}
            >
              <UploadIcon size={14} />
              {installing || busy === 'install' ? 'Installing…' : 'Install backend on AI Box'}
            </button>
            <p className="hint-text">
              The backend bundle is checksum-verified before use. The setup service closes during handoff and only the
              installed backend remains on this port.
            </p>
          </section>
        ) : null}

        {/* Discovery */}
        {!pending ? (
          <section className="panel-section">
            <div className="panel-section-header">
              <span className="section-label">AI Boxes on this network</span>
              <button
                type="button"
                className="icon-btn subtle"
                title="Refresh discovery"
                onClick={() => void refreshDiscovery()}
                disabled={busy === 'discovery'}
              >
                <RefreshIcon size={14} />
              </button>
            </div>
            {status.backends.discovered.length === 0 ? (
              <div className="empty-card">
                <BoxIcon size={20} />
                <div>
                  <div className="empty-card-title">No AI Boxes found yet</div>
                  <div className="card-text">
                    Power on the AI Box and make sure it is on the same local network. Discovery refreshes automatically.
                  </div>
                </div>
              </div>
            ) : (
              <div className="device-list">
                {status.backends.discovered.map((discovered) => {
                  const info = parseDiscovered(discovered);
                  const trusted = trustedById.get(discovered.backendId);
                  const isActive = online && status.connection.activeBackendId === discovered.backendId;
                  const isPending = false;
                  const isBootstrap = info?.mode === 'bootstrap';
                  return (
                    <div key={discovered.backendId} className="device-row">
                      <div className="device-main">
                        <div className="device-name-row">
                          <span className="device-name">{discovered.name}</span>
                          <span className={`mode-badge ${isBootstrap ? 'setup' : 'ready'}`}>
                            {isBootstrap ? 'Needs setup' : 'Backend ready'}
                          </span>
                          {trusted ? <span className="mode-badge trusted">Paired</span> : null}
                        </div>
                        <div className="device-meta">
                          <code>{shortId(discovered.backendId)}</code>
                          {info ? (
                            <span>
                              {info.host}:{info.port}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {isActive ? (
                        <span className="btn tiny ghost active-label">
                          <CheckIcon size={12} />
                          Active
                        </span>
                      ) : trusted ? (
                        <button
                          type="button"
                          className="btn tiny ghost"
                          onClick={() => void selectBackend(discovered.backendId)}
                          disabled={busy !== null || isPending}
                        >
                          Use
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn tiny primary"
                          onClick={() => void beginPairing({ backendId: discovered.backendId })}
                          disabled={busy !== null || Boolean(pending)}
                        >
                          <LinkIcon size={12} />
                          Set up
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <details className="advanced-box">
              <summary>Connect by address instead</summary>
              <p className="hint-text">
                Use this only if automatic discovery is blocked on your network. Enter the AI Box address and port.
              </p>
              <div className="manual-row">
                <input
                  className="input"
                  placeholder="Host or IP address"
                  value={manualHost}
                  onChange={(event) => setManualHost(event.target.value)}
                  disabled={busy !== null}
                />
                <input
                  className="input port-input"
                  placeholder="Port"
                  inputMode="numeric"
                  value={manualPort}
                  onChange={(event) => setManualPort(event.target.value.replace(/\D/g, '').slice(0, 5))}
                  disabled={busy !== null}
                />
                <button
                  type="button"
                  className="btn ghost"
                  onClick={beginManualPairing}
                  disabled={busy !== null || Boolean(pending)}
                >
                  Connect
                </button>
              </div>
            </details>
          </section>
        ) : null}

        {/* Trusted boxes */}
        {status.backends.trusted.length > 0 ? (
          <section className="panel-section">
            <div className="panel-section-header">
              <span className="section-label">Paired AI Boxes</span>
            </div>
            <div className="device-list">
              {status.backends.trusted.map((backend) => {
                const isActive = status.connection.activeBackendId === backend.backendId;
                return (
                  <div key={backend.backendId} className={`device-row${isActive ? ' active' : ''}`}>
                    <div className="device-main">
                      <div className="device-name-row">
                        <span className="device-name">{backend.name}</span>
                        {isActive ? (
                          <span className={`mode-badge ${online ? 'trusted' : 'offline'}`}>
                            {online ? 'Active' : 'Active · offline'}
                          </span>
                        ) : null}
                      </div>
                      <div className="device-meta">
                        <code>{shortId(backend.backendId)}</code>
                        <span>
                          {backend.host}:{backend.port}
                        </span>
                      </div>
                    </div>
                    <div className="device-actions">
                      {!isActive ? (
                        <button
                          type="button"
                          className="btn tiny ghost"
                          onClick={() => void selectBackend(backend.backendId)}
                          disabled={busy !== null}
                        >
                          Use
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn tiny ghost danger-text"
                        onClick={() => void forgetBackend(backend)}
                        disabled={busy !== null}
                        title="Forget this AI Box on this desktop"
                      >
                        Forget
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Connected box administration */}
        {online && activeBackend ? (
          <section className="panel-section">
            <div className="panel-section-header">
              <span className="section-label">Authorize another desktop</span>
            </div>
            {pairingWindow && windowSeconds > 0 ? (
              <div className="window-card">
                <div className="window-card-label">One-time pairing code</div>
                <div className="window-code-row">
                  <span className="window-code">{formatCode(pairingWindow.code)}</span>
                  <button
                    type="button"
                    className="btn tiny ghost"
                    onClick={() => void copyCode(pairingWindow.code)}
                    title="Copy pairing code"
                  >
                    {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div className="window-card-footer">
                  <span>Enter this code on the other desktop. Expires in {formatCountdown(windowSeconds)}.</span>
                  <button type="button" className="btn tiny ghost" onClick={() => setPairingWindow(null)}>
                    Hide
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn wide"
                onClick={() => void openPairingWindow()}
                disabled={busy !== null}
              >
                <LinkIcon size={14} />
                {busy === 'window' ? 'Opening…' : 'Open a pairing window'}
              </button>
            )}
            <p className="hint-text">
              New desktops need this short-lived code in addition to their own device key. The code is shown only here,
              never sent over the network.
            </p>
          </section>
        ) : null}

        {online && activeBackend ? (
          <section className="panel-section">
            <div className="panel-section-header">
              <span className="section-label">Trusted desktops on this AI Box</span>
              <button
                type="button"
                className="icon-btn subtle"
                onClick={() => void loadDevices()}
                title="Refresh trusted desktops"
              >
                <RefreshIcon size={14} />
              </button>
            </div>
            {devicesError ? (
              <div className="callout danger">
                <AlertIcon size={14} />
                <span>{devicesError}</span>
              </div>
            ) : devices === null ? (
              <div className="empty-hint">Loading trusted desktops…</div>
            ) : devices.length === 0 ? (
              <div className="empty-hint">No desktops are trusted yet.</div>
            ) : (
              <div className="device-list">
                {devices.map((device) => (
                  <div key={device.deviceId} className="device-row">
                    <div className="device-main">
                      <div className="device-name-row">
                        <span className="device-name">{device.name}</span>
                        {device.current ? <span className="mode-badge trusted">This desktop</span> : null}
                        {devicesMode === 'bootstrap' ? <span className="mode-badge setup">Setup agent</span> : null}
                      </div>
                      <div className="device-meta">
                        <code title={device.deviceId}>{shortId(device.deviceId)}</code>
                        <span>paired {new Date(device.pairedAt).toLocaleDateString()}</span>
                      </div>
                    </div>
                    {!device.current ? (
                      <button
                        type="button"
                        className="btn tiny ghost danger-text"
                        onClick={() => void revokeDevice(device)}
                        disabled={busy !== null}
                        title="Revoke this desktop's access"
                      >
                        <TrashIcon size={12} />
                        Revoke
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
            <p className="hint-text">
              Revoking removes the desktop&apos;s public key from this AI Box. It is disconnected immediately and must be
              paired again to reconnect.
            </p>
          </section>
        ) : null}
      </div>
    </aside>
  );
}
