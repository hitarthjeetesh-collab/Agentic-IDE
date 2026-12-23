import { useEffect, useRef } from 'react';
import { basicSetup } from 'codemirror';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { HighlightStyle, indentUnit, syntaxHighlighting, type LanguageSupport } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { markdown } from '@codemirror/lang-markdown';
import { json } from '@codemirror/lang-json';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';

const languageCompartment = new Compartment();

function languageFor(filename: string): LanguageSupport | null {
  const lower = filename.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  switch (ext) {
    case 'ts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript({ jsx: ext === 'js' });
    case 'jsx':
      return javascript({ jsx: true });
    case 'py':
    case 'pyi':
      return python();
    case 'md':
    case 'markdown':
    case 'mdx':
      return markdown();
    case 'json':
    case 'jsonc':
      return json();
    case 'html':
    case 'htm':
      return html();
    case 'css':
    case 'scss':
      return css();
    default:
      return null;
  }
}

const highlighting = HighlightStyle.define([
  {
    tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword],
    color: 'var(--ai-color-accent-primary)',
    fontWeight: '500',
  },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--ai-color-success)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--ai-color-warning)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--ai-color-text-muted)', fontStyle: 'italic' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--ai-color-info)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: 'var(--ai-color-accent-hover)' },
  { tag: [t.propertyName, t.attributeName], color: 'var(--ai-color-text-primary)' },
  { tag: [t.operator, t.punctuation, t.bracket], color: 'var(--ai-color-text-secondary)' },
  { tag: [t.heading], color: 'var(--ai-color-accent-hover)', fontWeight: '600' },
  { tag: [t.link, t.url], color: 'var(--ai-color-accent-primary)', textDecoration: 'underline' },
  { tag: [t.invalid], color: 'var(--ai-color-danger)' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--ai-color-text-muted)' },
]);

function editorTheme(base: 'dark' | 'light'): Extension {
  return EditorView.theme(
    {
      '&': {
        height: '100%',
        color: 'var(--ai-color-text-primary)',
        backgroundColor: 'var(--ai-color-editor)',
        fontSize: 'var(--ai-typography-size-md)',
      },
      '.cm-scroller': {
        fontFamily: 'var(--ai-typography-font-mono)',
        lineHeight: '1.55',
        overflow: 'auto',
      },
      '.cm-content': {
        caretColor: 'var(--ai-color-accent-primary)',
        padding: '10px 0 24px',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--ai-color-editor)',
        color: 'var(--ai-color-text-muted)',
        border: 'none',
        borderRight: '1px solid var(--ai-color-border-subtle)',
        fontFamily: 'var(--ai-typography-font-mono)',
      },
      '.cm-lineNumbers .cm-gutterElement': {
        padding: '0 12px 0 16px',
        minWidth: '48px',
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'var(--ai-color-surface)',
        color: 'var(--ai-color-text-secondary)',
      },
      '.cm-activeLine': {
        backgroundColor: 'color-mix(in srgb, var(--ai-color-accent-primary) 7%, transparent)',
      },
      '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, & ::selection': {
        backgroundColor: 'color-mix(in srgb, var(--ai-color-accent-primary) 28%, transparent)',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--ai-color-accent-primary)',
        borderLeftWidth: '2px',
      },
      '.cm-foldPlaceholder': {
        backgroundColor: 'var(--ai-color-elevated)',
        border: '1px solid var(--ai-color-border-strong)',
        color: 'var(--ai-color-text-secondary)',
      },
      '.cm-tooltip': {
        backgroundColor: 'var(--ai-color-elevated)',
        border: '1px solid var(--ai-color-border-strong)',
        color: 'var(--ai-color-text-primary)',
        boxShadow: 'var(--ai-shadow-raised)',
      },
      '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
        backgroundColor: 'var(--ai-color-accent-muted)',
        color: 'var(--ai-color-text-primary)',
      },
      '.cm-tooltip-autocomplete > ul': {
        fontFamily: 'var(--ai-typography-font-mono)',
      },
      '.cm-panels': {
        backgroundColor: 'var(--ai-color-surface)',
        color: 'var(--ai-color-text-primary)',
        borderColor: 'var(--ai-color-border-subtle)',
      },
      '.cm-panels.cm-panels-bottom': {
        borderTop: '1px solid var(--ai-color-border-subtle)',
      },
      '.cm-textfield': {
        backgroundColor: 'var(--ai-color-elevated)',
        color: 'var(--ai-color-text-primary)',
        border: '1px solid var(--ai-color-border-strong)',
        borderRadius: 'var(--ai-radius-sm)',
      },
      '.cm-button': {
        backgroundImage: 'none',
        backgroundColor: 'var(--ai-color-elevated)',
        color: 'var(--ai-color-text-primary)',
        border: '1px solid var(--ai-color-border-strong)',
        borderRadius: 'var(--ai-radius-sm)',
      },
      '.cm-searchMatch': {
        backgroundColor: 'color-mix(in srgb, var(--ai-color-warning) 28%, transparent)',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: 'color-mix(in srgb, var(--ai-color-warning) 48%, transparent)',
      },
      '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
        backgroundColor: 'color-mix(in srgb, var(--ai-color-accent-primary) 18%, transparent)',
        outline: '1px solid color-mix(in srgb, var(--ai-color-accent-primary) 55%, transparent)',
      },
    },
    { dark: base === 'dark' },
  );
}

export interface CodeEditorProps {
  filename: string;
  value: string;
  themeBase: 'dark' | 'light';
  onChange: (value: string) => void;
  onSave: () => void;
}

export function CodeEditor({ filename, value, themeBase, onChange, onSave }: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const lastEmittedRef = useRef(value);
  const initialRef = useRef({ value, themeBase, filename });

  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const initial = initialRef.current;
    const language = languageFor(initial.filename);
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initial.value,
        extensions: [
          basicSetup,
          EditorView.lineWrapping,
          EditorState.tabSize.of(2),
          indentUnit.of('  '),
          languageCompartment.of(language ?? []),
          themeCompartmentRef.current.of(editorTheme(initial.themeBase)),
          syntaxHighlighting(highlighting),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                onSaveRef.current();
                return true;
              },
            },
            indentWithTab,
          ]),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            const next = update.state.doc.toString();
            lastEmittedRef.current = next;
            onChangeRef.current(next);
          }),
          EditorView.contentAttributes.of({
            'aria-label': `Editor for ${initial.filename}`,
            spellcheck: 'false',
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current && value !== lastEmittedRef.current) {
      lastEmittedRef.current = value;
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.reconfigure(languageFor(filename) ?? []),
    });
  }, [filename]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(editorTheme(themeBase)),
    });
  }, [themeBase]);

  return <div className="editor-host" ref={hostRef} />;
}
