import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { frostTheme, obsidianTheme, themeToCssVariables } from '@agentic-ide/design-system';
import {
  api,
  errorCode,
  errorMessage,
  fetchStatus,
  type DiffResult,
  type FileEntry,
  type HostStatus,
} from './api';
import { AIPanel } from './components/AIPanel';
import { AiBoxPanel } from './components/AiBoxPanel';
import { CodeEditor } from './components/CodeEditor';
import { DiffViewer } from './components/DiffViewer';
import { Explorer } from './components/Explorer';
import { GlobalSearch } from './components/GlobalSearch';
import { HistoryPanel, type DiffRequest } from './components/HistoryPanel';
import { HelperBubble } from './components/HelperBubble';
import { HelperOrb } from './components/HelperOrb';
import { RuntimePanel } from './components/RuntimePanel';
import { UpdateBanner } from './components/UpdateBanner';
import {
  AlertIcon,
  BoxIcon,
  CheckIcon,
  CloseIcon,
  DiffIcon,
  FolderOpenIcon,
  FolderIcon,
  HistoryIcon,
  MoonIcon,
  PlayIcon,
  SaveIcon,
  SparkIcon,
  SunIcon,
  FilesIcon,
} from './components/Icons';

interface OpenFileState {
  projectId: string;
  path: string;
  content: string;
  savedContent: string;
  revision: string | null;
  loading: boolean;
  saving: boolean;
  error?: string | undefined;
  conflict?: boolean | undefined;
}

interface ToastItem {
  id: number;
  kind: 'info' | 'success' | 'error';
  message: string;
}

type ThemeId = 'obsidian' | 'frost';
type Activity = 'explorer' | 'history' | 'runtime' | 'ai';

function fileKey(projectId: string, path: string): string {
  return `${projectId}:${path}`;
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

function initialTheme(): ThemeId {
  try {
    return window.localStorage.getItem('agentic.theme') === 'frost' ? 'frost' : 'obsidian';
  } catch {
    return 'obsidian';
  }
}

function connectionPill(status: HostStatus | null, hostError: string | null): {
  className: string;
  label: string;
  title: string;
} {
  if (!status) {
    return {
      className: hostError ? 'error' : 'connecting',
      label: hostError ? 'Host offline' : 'Starting…',
      title: hostError ?? 'Connecting to the local workspace host',
    };
  }
  const active = status.backends.trusted.find((backend) => backend.backendId === status.connection.activeBackendId);
  if (status.connection.state === 'online') {
    if (status.connection.mode === 'bootstrap') {
      return {
        className: 'setup',
        label: active ? `${active.name} · setup` : 'AI Box setup',
        title: 'Paired with the AI Box, but its backend is not installed yet',
      };
    }
    return {
      className: 'online',
      label: active?.name ?? 'AI Box online',
      title: 'Connected to the AI Box backend',
    };
  }
  if (status.connection.state === 'connecting') {
    return {
      className: 'connecting',
      label: active ? `${active.name} · connecting` : 'Connecting…',
      title: status.connection.lastError ?? 'Connecting to the AI Box',
    };
  }
  return {
    className: active ? 'offline' : 'local',
    label: active ? `${active.name} · offline` : 'Local only',
    title: active
      ? 'AI Box is offline. Editing, saves and history continue locally.'
      : 'No AI Box paired. Editing works locally.',
  };
}

function ToastView({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), toast.kind === 'error' ? 6500 : 4000);
    return () => window.clearTimeout(timer);
  }, [toast, onDismiss]);
  return (
    <div className={`toast toast-${toast.kind}`} role="status">
      <span className="toast-icon">
        {toast.kind === 'error' ? <AlertIcon size={14} /> : toast.kind === 'success' ? <CheckIcon size={14} /> : <SparkIcon size={14} />}
      </span>
      <span className="toast-message">{toast.message}</span>
      <button type="button" className="icon-btn subtle" onClick={() => onDismiss(toast.id)} title="Dismiss">
        <CloseIcon size={12} />
      </button>
    </div>
  );
}

export function App() {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [hostError, setHostError] = useState<string | null>(null);
  const [themeId, setThemeId] = useState<ThemeId>(initialTheme);
  const [activity, setActivity] = useState<Activity>('explorer');
  const [panelOpen, setPanelOpen] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [helperOpen, setHelperOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [helperSettings, setHelperSettings] = useState<{ askBeforeModify: boolean }>({
    askBeforeModify: true,
  });
  const [projectFiles, setProjectFiles] = useState<Record<string, FileEntry[]>>({});
  const [fileErrors, setFileErrors] = useState<Record<string, string | undefined>>({});
  const [tabs, setTabs] = useState<Record<string, string[]>>({});
  const [openFiles, setOpenFiles] = useState<Record<string, OpenFileState>>({});
  const [activeFiles, setActiveFiles] = useState<Record<string, string | null>>({});
  const [diffRequest, setDiffRequest] = useState<DiffRequest | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const openFilesRef = useRef(openFiles);
  const loadingKeysRef = useRef(new Set<string>());
  const toastIdRef = useRef(0);

  openFilesRef.current = openFiles;

  const theme = themeId === 'frost' ? frostTheme : obsidianTheme;

  useEffect(() => {
    const variables = themeToCssVariables(theme);
    const root = document.documentElement;
    for (const [name, value] of Object.entries(variables)) root.style.setProperty(name, value);
    root.dataset.theme = theme.base;
    root.style.colorScheme = theme.base;
    try {
      window.localStorage.setItem('agentic.theme', themeId);
    } catch {
      // Theme persistence is best-effort.
    }
  }, [theme, themeId]);

  const addToast = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = (toastIdRef.current += 1);
    setToasts((previous) => [...previous.slice(-4), { id, kind, message }]);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((previous) => previous.filter((toast) => toast.id !== id));
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await fetchStatus();
      setStatus(next);
      setHostError(null);
      setActiveProjectId((previous) => {
        if (previous && next.projects.some((project) => project.projectId === previous)) return previous;
        return next.projects[0]?.projectId ?? null;
      });
    } catch (cause) {
      setHostError(errorMessage(cause));
    }
  }, []);

  const refreshFiles = useCallback(async (projectId: string) => {
    try {
      const result = await api.request('files.list', { projectId, path: '' });
      setProjectFiles((previous) => ({ ...previous, [projectId]: result.entries }));
      setFileErrors((previous) => {
        if (!(projectId in previous)) return previous;
        const next = { ...previous };
        delete next[projectId];
        return next;
      });
    } catch (cause) {
      setFileErrors((previous) => ({ ...previous, [projectId]: errorMessage(cause) }));
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    const timer = window.setInterval(() => void refreshStatus(), 5000);
    return () => window.clearInterval(timer);
  }, [refreshStatus]);

  // Tells Electron's main process that the renderer mounted. After a desktop
  // update this confirms the new version started cleanly so the host daemon
  // keeps it; if the renderer never mounts, the previous version is restored.
  useEffect(() => {
    api.rendererReady();
  }, []);

  useEffect(() => {
    return api.onNotification((notification) => {
      if (notification.type !== 'changed') return;
      if (notification.reason === 'files') {
        if (notification.projectId) void refreshFiles(notification.projectId);
        setHistoryRefreshKey((value) => value + 1);
        return;
      }
      void refreshStatus();
    });
  }, [refreshFiles, refreshStatus]);

  useEffect(() => {
    if (activeProjectId) void refreshFiles(activeProjectId);
  }, [activeProjectId, refreshFiles]);

  const activeProject = useMemo(
    () => status?.projects.find((project) => project.projectId === activeProjectId) ?? null,
    [status, activeProjectId],
  );
  const projectTabs = activeProjectId ? tabs[activeProjectId] ?? [] : [];
  const activeFilePath = activeProjectId ? activeFiles[activeProjectId] ?? null : null;
  const activeFile = activeProjectId && activeFilePath ? openFiles[fileKey(activeProjectId, activeFilePath)] ?? null : null;
  const isDirty = (file: OpenFileState | null): boolean => Boolean(file && file.content !== file.savedContent);
  const hasUnsavedChanges = useMemo(
    () => Object.values(openFiles).some((file) => file.content !== file.savedContent),
    [openFiles],
  );

  const handleOpenFolder = useCallback(async () => {
    try {
      const root = await api.openDirectory();
      if (!root) return;
      const project = await api.request('projects.open', { root });
      setActiveProjectId(project.projectId);
      setActivity('explorer');
      await refreshStatus();
      await refreshFiles(project.projectId);
      addToast('success', `Opened ${project.name}`);
    } catch (cause) {
      addToast('error', errorMessage(cause));
    }
  }, [addToast, refreshFiles, refreshStatus]);

  const selectProject = useCallback((projectId: string) => {
    setActiveProjectId(projectId);
  }, []);

  const closeProject = useCallback(
    async (projectId: string) => {
      const dirty = Object.values(openFilesRef.current).some(
        (file) => file.projectId === projectId && file.content !== file.savedContent,
      );
      if (dirty && !window.confirm('This project has unsaved changes. Close it anyway?')) return;
      try {
        await api.request('projects.close', { projectId });
        setTabs((previous) => {
          const next = { ...previous };
          delete next[projectId];
          return next;
        });
        setActiveFiles((previous) => {
          const next = { ...previous };
          delete next[projectId];
          return next;
        });
        setOpenFiles((previous) => {
          const next: Record<string, OpenFileState> = {};
          for (const [key, value] of Object.entries(previous)) {
            if (value.projectId !== projectId) next[key] = value;
          }
          return next;
        });
        setActiveProjectId((previous) => (previous === projectId ? null : previous));
        await refreshStatus();
      } catch (cause) {
        addToast('error', errorMessage(cause));
      }
    },
    [addToast, refreshStatus],
  );

  const openFile = useCallback(
    async (path: string) => {
      const projectId = activeProjectId;
      if (!projectId) return;
      const key = fileKey(projectId, path);
      setTabs((previous) => {
        const existing = previous[projectId] ?? [];
        if (existing.includes(path)) return previous;
        return { ...previous, [projectId]: [...existing, path] };
      });
      setActiveFiles((previous) => ({ ...previous, [projectId]: path }));
      if (openFilesRef.current[key] || loadingKeysRef.current.has(key)) return;
      loadingKeysRef.current.add(key);
      setOpenFiles((previous) => ({
        ...previous,
        [key]: {
          projectId,
          path,
          content: '',
          savedContent: '',
          revision: null,
          loading: true,
          saving: false,
        },
      }));
      try {
        const file = await api.request('files.read', { projectId, path });
        setOpenFiles((previous) => {
          const current = previous[key];
          if (!current) return previous;
          return {
            ...previous,
            [key]: {
              ...current,
              content: file.content,
              savedContent: file.content,
              revision: file.revision,
              loading: false,
              error: undefined,
              conflict: false,
            },
          };
        });
      } catch (cause) {
        setOpenFiles((previous) => {
          const next = { ...previous };
          delete next[key];
          return next;
        });
        setTabs((previous) => {
          const nextTabs = (previous[projectId] ?? []).filter((value) => value !== path);
          return { ...previous, [projectId]: nextTabs };
        });
        setActiveFiles((previous) => {
          if (previous[projectId] !== path) return previous;
          const remaining = (tabs[projectId] ?? []).filter((value) => value !== path);
          return { ...previous, [projectId]: remaining.at(-1) ?? null };
        });
        addToast('error', `Could not open ${path}: ${errorMessage(cause)}`);
      } finally {
        loadingKeysRef.current.delete(key);
      }
    },
    [activeProjectId, addToast, tabs],
  );

  const closeTab = useCallback((projectId: string, path: string) => {
    const key = fileKey(projectId, path);
    const file = openFilesRef.current[key];
    if (file && file.content !== file.savedContent) {
      if (!window.confirm(`Close ${baseName(path)} without saving your changes?`)) return;
    }
    setTabs((previous) => {
      const list = previous[projectId] ?? [];
      const index = list.indexOf(path);
      const remaining = list.filter((value) => value !== path);
      setActiveFiles((activePrevious) => {
        if (activePrevious[projectId] !== path) return activePrevious;
        const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
        return { ...activePrevious, [projectId]: next };
      });
      return { ...previous, [projectId]: remaining };
    });
    setOpenFiles((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);

  const updateContent = useCallback((key: string, value: string) => {
    setOpenFiles((previous) => {
      const current = previous[key];
      if (!current || current.content === value) return previous;
      return { ...previous, [key]: { ...current, content: value } };
    });
  }, []);

  const saveFile = useCallback(
    async (projectId: string, path: string) => {
      const key = fileKey(projectId, path);
      const file = openFilesRef.current[key];
      if (!file || file.loading || file.saving || file.revision === null) return;
      const contentToSave = file.content;
      setOpenFiles((previous) => {
        const current = previous[key];
        if (!current) return previous;
        return { ...previous, [key]: { ...current, saving: true, error: undefined } };
      });
      try {
        const result = await api.request('files.write', {
          projectId,
          path,
          content: contentToSave,
          expectedRevision: file.revision,
        });
        setOpenFiles((previous) => {
          const current = previous[key];
          if (!current) return previous;
          return {
            ...previous,
            [key]: {
              ...current,
              revision: result.revision,
              savedContent: contentToSave,
              saving: false,
              conflict: false,
              error: undefined,
            },
          };
        });
        setHistoryRefreshKey((value) => value + 1);
      } catch (cause) {
        const code = errorCode(cause);
        const message = errorMessage(cause);
        setOpenFiles((previous) => {
          const current = previous[key];
          if (!current) return previous;
          return {
            ...previous,
            [key]: {
              ...current,
              saving: false,
              error: message,
              conflict: code === 'CONFLICT' || code === 'REVISION_CONFLICT',
            },
          };
        });
        addToast('error', `Could not save ${path}: ${message}`);
      }
    },
    [addToast],
  );

  const reloadFile = useCallback(
    async (projectId: string, path: string) => {
      const key = fileKey(projectId, path);
      try {
        const file = await api.request('files.read', { projectId, path });
        setOpenFiles((previous) => {
          const current = previous[key];
          if (!current) return previous;
          return {
            ...previous,
            [key]: {
              ...current,
              content: file.content,
              savedContent: file.content,
              revision: file.revision,
              loading: false,
              error: undefined,
              conflict: false,
            },
          };
        });
        addToast('info', `Reloaded ${path} from disk`);
      } catch (cause) {
        addToast('error', errorMessage(cause));
      }
    },
    [addToast],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      const target = event.target as HTMLElement | null;

      if (key === 's') {
        if (target?.closest?.('.cm-editor')) return;
        if (!activeProjectId || !activeFilePath) return;
        event.preventDefault();
        void saveFile(activeProjectId, activeFilePath);
      } else if (key === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      } else if (key === 'h') {
        event.preventDefault();
        setHelperOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeProjectId, activeFilePath, saveFile]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedChanges]);

  const pill = connectionPill(status, hostError);
  const online = status?.connection.state === 'online';

  return (
    <div className="app">
      <header className="titlebar">
        <div className="brand">
          <span className="brand-orb" />
          <span className="brand-name">Agentic IDE</span>
        </div>
        <span className="titlebar-divider" />
        {activeProject ? (
          <div className="project-crumb" title={activeProject.root}>
            <FolderIcon size={14} />
            <span className="crumb-project">{activeProject.name}</span>
            {activeFilePath ? (
              <>
                <span className="crumb-sep">/</span>
                <span className="crumb-file">{activeFilePath}</span>
              </>
            ) : null}
            {isDirty(activeFile) ? <span className="dirty-dot" title="Unsaved changes" /> : null}
          </div>
        ) : (
          <span className="muted-text titlebar-hint">Local-first workspace</span>
        )}
        <div className="titlebar-spacer" />
        <button
          type="button"
          className={`connection-pill pill-${pill.className}`}
          onClick={() => setPanelOpen((value) => !value)}
          title={pill.title}
        >
          <span className="status-dot" />
          <span className="pill-label">{pill.label}</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={() => setThemeId((value) => (value === 'obsidian' ? 'frost' : 'obsidian'))}
          title={themeId === 'obsidian' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {themeId === 'obsidian' ? <SunIcon size={16} /> : <MoonIcon size={16} />}
        </button>
        <button type="button" className="btn ghost titlebar-open" onClick={() => void handleOpenFolder()}>
          <FolderOpenIcon size={14} />
          Open Folder
        </button>
      </header>

      <UpdateBanner />

      <div className="workspace-body">
        <nav className="rail" aria-label="Activity">
          <button
            type="button"
            className={`rail-btn${activity === 'explorer' ? ' active' : ''}`}
            onClick={() => setActivity('explorer')}
            title="Explorer"
            aria-pressed={activity === 'explorer'}
          >
            <FilesIcon size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn${activity === 'history' ? ' active' : ''}`}
            onClick={() => setActivity('history')}
            title="History and snapshots"
            aria-pressed={activity === 'history'}
          >
            <HistoryIcon size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn${activity === 'runtime' ? ' active' : ''}`}
            onClick={() => setActivity('runtime')}
            title="Project runtime"
            aria-pressed={activity === 'runtime'}
          >
            <PlayIcon size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn${activity === 'ai' ? ' active' : ''}`}
            onClick={() => setActivity('ai')}
            title="AI orchestration"
            aria-pressed={activity === 'ai'}
          >
            <SparkIcon size={19} />
          </button>
          <div className="rail-spacer" />
          <button
            type="button"
            className={`rail-btn ai-rail-btn${panelOpen ? ' active' : ''}`}
            onClick={() => setPanelOpen((value) => !value)}
            title="AI Box connection and setup"
            aria-pressed={panelOpen}
          >
            <BoxIcon size={19} />
            <span className={`rail-status-dot dot-${pill.className}`} />
          </button>
        </nav>

        {activity === 'explorer' ? (
          <Explorer
            projects={status?.projects ?? []}
            activeProjectId={activeProjectId}
            onSelectProject={selectProject}
            onCloseProject={(projectId) => void closeProject(projectId)}
            onOpenFolder={() => void handleOpenFolder()}
            onRefresh={(projectId) => void refreshFiles(projectId)}
            entries={activeProjectId ? projectFiles[activeProjectId] : undefined}
            listError={activeProjectId ? fileErrors[activeProjectId] ?? null : null}
            activeFilePath={activeFilePath}
            onOpenFile={(path) => void openFile(path)}
          />
        ) : activity === 'runtime' ? (
          <RuntimePanel projectId={activeProjectId} onToast={addToast} />
        ) : activity === 'ai' ? (
          <AIPanel projectId={activeProjectId} onClose={() => setActivity('explorer')} onToast={addToast} />
        ) : (
          <HistoryPanel
            projectId={activeProjectId}
            refreshKey={historyRefreshKey}
            onOpenDiff={setDiffRequest}
            onToast={addToast}
          />
        )}

        <main className="editor-pane">
          {!activeProject ? (
            <div className="welcome">
              <div className="welcome-content">
                <div className="welcome-brand">
                  <span className="brand-orb large" />
                  <div>
                    <h1>Agentic IDE</h1>
                    <p className="welcome-kicker">Local-first editing · AI on your own box</p>
                  </div>
                </div>
                <p className="welcome-lede">
                  Open a project and start editing immediately. Your files, Git and history stay on this computer — the
                  AI Box adds intelligence when you connect it, and never blocks local work.
                </p>
                {hostError ? (
                  <div className="callout danger welcome-error">
                    <AlertIcon size={16} />
                    <span>Could not reach the local workspace host: {hostError}</span>
                    <button type="button" className="btn tiny ghost" onClick={() => void refreshStatus()}>
                      Retry
                    </button>
                  </div>
                ) : null}
                <div className="welcome-actions">
                  <button type="button" className="btn primary large" onClick={() => void handleOpenFolder()}>
                    <FolderOpenIcon size={16} />
                    Open a Folder
                  </button>
                  <button type="button" className="btn large" onClick={() => setPanelOpen(true)}>
                    <SparkIcon size={16} />
                    {online ? 'Manage AI Box' : 'Connect an AI Box'}
                  </button>
                </div>
                {status && status.projects.length > 0 ? (
                  <div className="welcome-recent">
                    <div className="section-label">Open projects</div>
                    {status.projects.map((project) => (
                      <button
                        key={project.projectId}
                        type="button"
                        className="recent-row"
                        onClick={() => selectProject(project.projectId)}
                      >
                        <FolderIcon size={15} />
                        <span className="recent-name">{project.name}</span>
                        <span className="recent-path">{project.root}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="welcome-grid">
                  <div className="welcome-card">
                    <FilesIcon size={18} />
                    <div className="welcome-card-title">Edit offline</div>
                    <p>Saving creates Git-backed history entries without touching your branch or index.</p>
                  </div>
                  <div className="welcome-card">
                    <HistoryIcon size={18} />
                    <div className="welcome-card-title">Snapshots &amp; diffs</div>
                    <p>Mark a good state, keep working, and compare any two history entries later.</p>
                  </div>
                  <div className="welcome-card">
                    <BoxIcon size={18} />
                    <div className="welcome-card-title">Headless AI Box</div>
                    <p>Discover it on the LAN, verify a one-time code, and install its backend from here.</p>
                  </div>
                </div>
                {status ? (
                  <div className="welcome-device">
                    <span>This desktop</span>
                    <code>{status.device.name}</code>
                    <code title={status.device.id}>{status.device.fingerprint}</code>
                  </div>
                ) : null}
              </div>
            </div>
          ) : projectTabs.length === 0 ? (
            <div className="editor-empty">
              <div className="editor-empty-inner">
                <span className="brand-orb medium" />
                <h2>{activeProject.name}</h2>
                <p>
                  Select a file in the Explorer to start editing. Changes are saved with <kbd>Ctrl</kbd> + <kbd>S</kbd>{' '}
                  and recorded in local history.
                </p>
                <div className="editor-empty-actions">
                  <button type="button" className="btn ghost" onClick={() => setActivity('history')}>
                    <HistoryIcon size={14} />
                    View history
                  </button>
                  <button type="button" className="btn ghost" onClick={() => setPanelOpen(true)}>
                    <BoxIcon size={14} />
                    AI Box
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="tab-bar" role="tablist">
                {projectTabs.map((path) => {
                  const key = fileKey(activeProjectId!, path);
                  const file = openFiles[key];
                  const dirty = file ? file.content !== file.savedContent : false;
                  const active = path === activeFilePath;
                  return (
                    <div key={path} className={`tab${active ? ' active' : ''}`} role="presentation">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className="tab-main"
                        onClick={() => setActiveFiles((previous) => ({ ...previous, [activeProjectId!]: path }))}
                        onAuxClick={(event) => {
                          if (event.button === 1) closeTab(activeProjectId!, path);
                        }}
                        title={path}
                      >
                        <span className="tab-name">{baseName(path)}</span>
                        {dirty ? <span className="dirty-dot" title="Unsaved changes" /> : null}
                      </button>
                      <button
                        type="button"
                        className="tab-close"
                        onClick={() => closeTab(activeProjectId!, path)}
                        title="Close tab"
                      >
                        <CloseIcon size={12} />
                      </button>
                    </div>
                  );
                })}
                <div className="tab-bar-fill" />
              </div>
              {activeFile?.error ? (
                <div className={`editor-banner${activeFile.conflict ? ' conflict' : ''}`}>
                  <AlertIcon size={14} />
                  <span>
                    {activeFile.conflict ? 'The file changed on disk since it was opened. ' : ''}
                    {activeFile.error}
                  </span>
                  <div className="editor-banner-actions">
                    {activeFile.conflict ? (
                      <button
                        type="button"
                        className="btn tiny"
                        onClick={() => void reloadFile(activeFile.projectId, activeFile.path)}
                      >
                        Reload from disk
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn tiny ghost"
                      onClick={() => void saveFile(activeFile.projectId, activeFile.path)}
                      disabled={activeFile.saving}
                    >
                      Retry save
                    </button>
                  </div>
                </div>
              ) : null}
              <div className="editor-surface">
                {activeFile ? (
                  activeFile.loading ? (
                    <div className="editor-empty">
                      <div className="editor-empty-inner">
                        <p>Opening {activeFile.path}…</p>
                      </div>
                    </div>
                  ) : (
                    <CodeEditor
                      key={fileKey(activeFile.projectId, activeFile.path)}
                      filename={activeFile.path}
                      value={activeFile.content}
                      themeBase={theme.base === 'light' ? 'light' : 'dark'}
                      onChange={(value) => updateContent(fileKey(activeFile.projectId, activeFile.path), value)}
                      onSave={() => void saveFile(activeFile.projectId, activeFile.path)}
                    />
                  )
                ) : (
                  <div className="editor-empty">
                    <div className="editor-empty-inner">
                      <p>Choose a file tab to start editing.</p>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </main>

        {panelOpen ? (
          status ? (
            <AiBoxPanel
              status={status}
              onClose={() => setPanelOpen(false)}
              onRefresh={(next) => {
                if (next) {
                  setStatus(next);
                  setHostError(null);
                } else {
                  void refreshStatus();
                }
              }}
              onToast={addToast}
            />
          ) : (
            <aside className="ai-panel">
              <div className="ai-panel-header">
                <div className="ai-panel-title">
                  <span className="brand-orb small" />
                  <span>AI Box</span>
                </div>
                <button type="button" className="icon-btn" onClick={() => setPanelOpen(false)} title="Close panel">
                  <CloseIcon size={16} />
                </button>
              </div>
              <div className="ai-panel-body">
                <div className="empty-hint">
                  {hostError ? `Workspace host unavailable: ${hostError}` : 'Connecting to the workspace host…'}
                </div>
              </div>
            </aside>
          )
        ) : null}
      </div>

      <footer className="statusbar">
        <span className={`statusbar-item status-${pill.className}`}>
          <span className="status-dot" />
          {pill.label}
        </span>
        {activeFilePath ? (
          <span className="statusbar-item path-item" title={activeFilePath}>
            {activeFilePath}
          </span>
        ) : (
          <span className="statusbar-item muted">Ready</span>
        )}
        <span className="statusbar-spacer" />
        {activeFile ? (
          <>
            {activeFile.saving ? (
              <span className="statusbar-item">Saving…</span>
            ) : isDirty(activeFile) ? (
              <button
                type="button"
                className="statusbar-save"
                onClick={() => void saveFile(activeFile.projectId, activeFile.path)}
                title="Save file (Ctrl+S)"
              >
                <SaveIcon size={12} />
                Unsaved changes · Save
              </button>
            ) : (
              <span className="statusbar-item saved">
                <CheckIcon size={12} />
                Saved
              </span>
            )}
            <span className="statusbar-item muted" title={activeFile.revision ?? undefined}>
              {activeFile.revision ? `rev ${activeFile.revision.slice(0, 8)}` : ''}
            </span>
          </>
        ) : null}
        <span className="statusbar-item muted">UTF-8</span>
        <span className="statusbar-item muted">LF</span>
      </footer>

      {diffRequest ? (
        <DiffViewer
          title={diffRequest.title}
          result={diffRequest.result}
          onClose={() => setDiffRequest(null)}
        />
      ) : null}

      <div className="toast-stack" aria-live="polite">
        {toasts.map((toast) => (
          <ToastView key={toast.id} toast={toast} onDismiss={dismissToast} />
        ))}
      </div>

      {/* Helper Orb - always present, click to open conversation */}
      <HelperOrb
        onOpen={() => setHelperOpen(true)}
        onClose={() => setHelperOpen(false)}
      />

      {/* Helper Conversation Bubble */}
      {helperOpen && (
        <HelperBubble
          isOpen={helperOpen}
          onClose={() => setHelperOpen(false)}
          projectId={activeProjectId}
        />
      )}

      {/* Global Search Overlay */}
      <GlobalSearch
        isOpen={searchOpen}
        onClose={() => setSearchOpen(false)}
        projectId={activeProjectId}
        onAskHelper={() => {
          setSearchOpen(false);
          setHelperOpen(true);
        }}
      />
    </div>
  );
}
