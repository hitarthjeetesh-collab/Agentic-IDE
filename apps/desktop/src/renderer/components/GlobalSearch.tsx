import { useCallback, useEffect, useRef, useState } from 'react';
import type { HelperSearchResult } from '@agentic-ide/contracts';
import { api, errorCode, errorMessage } from '../api';
import { CloseIcon, SearchIcon, SparkIcon } from './Icons';

/**
 * Global search overlay - Spotlight-style application search.
 *
 * Searches files, commands, settings, and panels. Results can be
 * selected to navigate. Exact name/keyword matches return relevant
 * results; natural-language queries offer an "Ask Helper" option.
 */
export function GlobalSearch({
  isOpen,
  onClose,
  projectId,
  onAskHelper,
}: {
  isOpen: boolean;
  onClose: () => void;
  projectId: string | null;
  onAskHelper: () => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<HelperSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedIndexRef = useRef(-1);

  // Focus input when search opens
  useEffect(() => {
    if (isOpen) {
      inputRef.current?.focus();
    }
  }, [isOpen]);

  // Reset when closing
  useEffect(() => {
    if (!isOpen) {
      setQuery('');
      setResults([]);
      setError(null);
      setSelectedIndexRef(-1);
    }
  }, [isOpen]);

  const setSelectedIndexRef = (index: number) => {
    selectedIndexRef.current = index;
  };

  const handleArrowDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    selectedIndexRef.current = Math.min(selectedIndexRef.current + 1, results.length - 1);
  };

  const handleArrowUp = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    selectedIndexRef.current = Math.max(selectedIndexRef.current - 1, -1);
  };

  const handleSearch = useCallback(async () => {
    const q = query.trim();
    if (!q) {
      setResults([]);
      setError(null);
      return;
    }

    setSearching(true);
    setError(null);

    try {
      const result = await api.request('orchestration.helper.search', {
        projectId: projectId ?? '',
        query: q,
        limit: 10,
      });
      setResults(result.results || []);
    } catch (cause) {
      setError(errorMessage(cause));
      setResults([]);
    } finally {
      setSearching(false);
    }
  }, [query, projectId, api]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value);
    setError(null);
    setSelectedIndexRef(-1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const selected = results[selectedIndexRef.current];
      if (selected) {
        // Navigate to the selected result
        if (selected.action) {
          // Handle navigation action
          if (selected.action.startsWith('open:')) {
            const path = selected.action.slice(5);
            // Open file via daemon
            api.request('orchestration.helper.navigate', {
              target: { type: 'file', path },
            }).catch(() => {
              setError('Could not open file');
            });
          } else if (selected.action === 'helper.ask') {
            // The UI should switch to asking the Helper
            // This is handled by the parent component
          }
        }
        onClose();
      } else {
        handleSearch();
      }
    } else if (e.key === 'ArrowDown') {
      handleArrowDown(e);
    } else if (e.key === 'ArrowUp') {
      handleArrowUp(e);
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    handleSearch();
  };

  const resultIcon = (type: string) => {
    switch (type) {
      case 'file': return <span className="search-result-icon file">📄</span>;
      case 'command': return <span className="search-result-icon command">⌨️</span>;
      case 'setting': return <span className="search-result-icon setting">⚙️</span>;
      case 'panel': return <span className="search-result-icon panel">📋</span>;
      case 'command-palette': return <span className="search-result-icon command-palette">💬</span>;
      default: return <span className="search-result-icon default">•</span>;
    }
  };

  if (!isOpen) return null;

  return (
    <div className="helper-global-search">
      <div className="helper-global-search-header">
        <SparkIcon size={16} />
        <span className="helper-global-search-title">Search</span>
        <button type="button" className="helper-global-search-close" onClick={onClose} title="Close">
          <CloseIcon size={16} />
        </button>
      </div>

      <form className="helper-global-search-form" onSubmit={handleSearchSubmit}>
        <input
          ref={inputRef}
          className="helper-global-search-input"
          placeholder="Search files, commands, settings…"
          value={query}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          autoFocus
        />
        {searching && <span className="helper-global-search-searching">Searching…</span>}
      </form>

      {error && <div className="helper-global-search-error">{error}</div>}

      <div className="helper-global-search-results">
        {results.length === 0 ? (
          <div className="helper-global-search-empty">
            {query.trim() ? 'No results found' : 'Type to search files, commands, settings…'}
          </div>
        ) : (
          results.map((result, idx) => (
            <div
              key={result.id}
              className={`helper-global-search-result ${selectedIndexRef.current === idx ? 'selected' : ''}`}
              onClick={() => {
                if (result.action) {
                  if (result.action.startsWith('open:')) {
                    api.request('orchestration.helper.navigate', {
                      target: { type: 'file', path: result.action.slice(5) },
                    }).catch(() => setError('Could not open file'));
                  }
                }
                onClose();
              }}
            >
              {resultIcon(result.type)}
              <div className="helper-global-search-result-info">
                <span className="helper-global-search-result-title">{result.title}</span>
                <span className="helper-global-search-result-subtitle">{result.subtitle}</span>
              </div>
              {result.path && <span className="helper-global-search-result-path">{result.path}</span>}
            </div>
          ))
        )}
      </div>

      <div className="helper-global-search-footer"
        onClick={() => {
          onAskHelper();
        }}
      >
        Ask Helper about "{query.trim()}" →
      </div>
    </div>
  );
}
