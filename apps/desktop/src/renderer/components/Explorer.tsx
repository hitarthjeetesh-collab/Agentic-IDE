import { useEffect, useMemo, useState } from 'react';
import type { DesktopProjectInfo, FileEntry } from '../api';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  FileIcon,
  FilesIcon,
  FolderIcon,
  FolderOpenIcon,
  RefreshIcon,
} from './Icons';

interface TreeNode {
  entry: FileEntry;
  children: TreeNode[];
}

function buildTree(entries: FileEntry[]): TreeNode[] {
  const roots: TreeNode[] = [];
  const byPath = new Map<string, TreeNode>();
  for (const entry of entries) {
    const node: TreeNode = { entry, children: [] };
    byPath.set(entry.path, node);
    const slash = entry.path.lastIndexOf('/');
    if (slash === -1) {
      roots.push(node);
    } else {
      const parentPath = entry.path.slice(0, slash);
      const parent = byPath.get(parentPath);
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
  }
  return roots;
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

function dirName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

function TreeRow({
  node,
  depth,
  expanded,
  onToggle,
  activeFilePath,
  onOpenFile,
}: {
  node: TreeNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  activeFilePath: string | null;
  onOpenFile: (path: string) => void;
}) {
  const { entry } = node;
  const isDirectory = entry.kind === 'directory';
  const isExpanded = expanded.has(entry.path);
  return (
    <>
      <button
        type="button"
        className={`tree-row${!isDirectory && activeFilePath === entry.path ? ' active' : ''}`}
        style={{ paddingLeft: 10 + depth * 13 }}
        onClick={() => (isDirectory ? onToggle(entry.path) : onOpenFile(entry.path))}
        title={entry.path}
      >
        <span className="tree-chevron">
          {isDirectory ? isExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} /> : null}
        </span>
        <span className={`tree-icon ${isDirectory ? 'dir' : 'file'}`}>
          {isDirectory ? isExpanded ? <FolderOpenIcon size={14} /> : <FolderIcon size={14} /> : <FileIcon size={14} />}
        </span>
        <span className="tree-name">{entry.name}</span>
      </button>
      {isDirectory && isExpanded
        ? node.children.map((child) => (
            <TreeRow
              key={child.entry.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              onToggle={onToggle}
              activeFilePath={activeFilePath}
              onOpenFile={onOpenFile}
            />
          ))
        : null}
    </>
  );
}

export interface ExplorerProps {
  projects: DesktopProjectInfo[];
  activeProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  onCloseProject: (projectId: string) => void;
  onOpenFolder: () => void;
  onRefresh: (projectId: string) => void;
  entries: FileEntry[] | undefined;
  listError: string | null;
  activeFilePath: string | null;
  onOpenFile: (path: string) => void;
}

export function Explorer({
  projects,
  activeProjectId,
  onSelectProject,
  onCloseProject,
  onOpenFolder,
  onRefresh,
  entries,
  listError,
  activeFilePath,
  onOpenFile,
}: ExplorerProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const activeProject = projects.find((project) => project.projectId === activeProjectId) ?? null;
  const tree = useMemo(() => buildTree(entries ?? []), [entries]);

  useEffect(() => {
    setExpanded(new Set());
  }, [activeProjectId]);

  const toggle = (path: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span className="sidebar-title">
          <FilesIcon size={14} />
          Explorer
        </span>
        <div className="sidebar-actions">
          <button type="button" className="icon-btn" onClick={onOpenFolder} title="Open folder">
            <FolderOpenIcon size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => activeProjectId && onRefresh(activeProjectId)}
            title="Refresh files"
            disabled={!activeProjectId}
          >
            <RefreshIcon size={14} />
          </button>
        </div>
      </div>

      <div className="project-section">
        <div className="section-label">Projects</div>
        {projects.length === 0 ? (
          <div className="empty-hint">No folders open yet.</div>
        ) : (
          <div className="project-list">
            {projects.map((project) => (
              <div
                key={project.projectId}
                className={`project-row${project.projectId === activeProjectId ? ' active' : ''}`}
              >
                <button
                  type="button"
                  className="project-select"
                  onClick={() => onSelectProject(project.projectId)}
                  title={project.root}
                >
                  <span className="project-name">{project.name}</span>
                  <span className="project-root">{project.root}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn subtle"
                  title="Close project"
                  onClick={() => onCloseProject(project.projectId)}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="explorer-tree-header">
        <span className="section-label">{activeProject ? baseName(activeProject.root) || activeProject.name : 'Files'}</span>
        {activeProject ? <span className="tree-root-hint" title={activeProject.root}>{dirName(activeProject.root)}</span> : null}
      </div>

      <div className="explorer-tree scroll-area">
        {!activeProject ? (
          <div className="empty-state-small">
            <p>Open a folder to start editing.</p>
            <button type="button" className="btn primary" onClick={onOpenFolder}>
              <FolderOpenIcon size={14} />
              Open Folder
            </button>
          </div>
        ) : listError ? (
          <div className="empty-state-small error-text">{listError}</div>
        ) : entries === undefined ? (
          <div className="empty-state-small">Loading files…</div>
        ) : tree.length === 0 ? (
          <div className="empty-state-small">This folder is empty.</div>
        ) : (
          tree.map((node) => (
            <TreeRow
              key={node.entry.path}
              node={node}
              depth={0}
              expanded={expanded}
              onToggle={toggle}
              activeFilePath={activeFilePath}
              onOpenFile={onOpenFile}
            />
          ))
        )}
      </div>
    </aside>
  );
}
