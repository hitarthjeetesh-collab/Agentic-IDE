import { useEffect } from 'react';
import type { DiffResult } from '../api';
import { CloseIcon, DiffIcon } from './Icons';

export interface DiffViewerProps {
  title: string;
  result: DiffResult;
  onClose: () => void;
}

function patchLines(patch: string) {
  return patch.split('\n').map((line, index) => {
    let kind = 'context';
    if (line.startsWith('@@')) kind = 'hunk';
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
      kind = 'meta';
    } else if (line.startsWith('+')) kind = 'add';
    else if (line.startsWith('-')) kind = 'del';
    return { line, kind, key: index };
  });
}

export function DiffViewer({ title, result, onClose }: DiffViewerProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose} role="presentation">
      <div
        className="modal diff-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Diff viewer"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title">
            <DiffIcon size={16} />
            <span>{title}</span>
            <span className="muted-text">
              {result.files.length} {result.files.length === 1 ? 'file' : 'files'} changed
            </span>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="Close diff">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="modal-body diff-body">
          {result.files.length === 0 ? (
            <div className="empty-state-small">No differences between these entries.</div>
          ) : (
            result.files.map((file) => (
              <section key={file.path} className="diff-file">
                <div className="diff-file-header">
                  <span className={`diff-status status-${file.status}`}>{file.status}</span>
                  <span className="diff-file-path">{file.path}</span>
                </div>
                <pre className="diff-patch">
                  {patchLines(file.patch).map(({ line, kind, key }) => (
                    <div key={key} className={`diff-line ${kind}`}>
                      {line || ' '}
                    </div>
                  ))}
                </pre>
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
