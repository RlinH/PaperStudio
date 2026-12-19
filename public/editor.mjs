let dependency;

function monacoReady() {
  if (dependency) return dependency;
  dependency = new Promise((resolve, reject) => {
    function loadEditor() {
      globalThis.MonacoEnvironment = {
        getWorkerUrl: () => '/vendor/monaco/base/worker/workerMain.js',
      };
      globalThis.require.config({paths: {vs: '/vendor/monaco'}});
      globalThis.require(['vs/editor/editor.main'], () => {
        const monaco = globalThis.monaco;
        monaco.languages.register({id: 'paperstudio-latex'});
        monaco.languages.setMonarchTokensProvider('paperstudio-latex', {
          tokenizer: {
            root: [
              [/%.*$/, 'comment'],
              [/\\[a-zA-Z@]+\*?/, 'keyword'],
              [/\\[^\s]/, 'keyword'],
              [/\$\$?|[&^_]/, 'operator'],
              [/[{}\[\]]/, '@brackets'],
              [/\d+(?:\.\d+)?/, 'number'],
            ],
          },
        });
        monaco.languages.setLanguageConfiguration('paperstudio-latex', {
          comments: {lineComment: '%'},
          brackets: [['{', '}'], ['[', ']'], ['(', ')']],
          autoClosingPairs: [{open: '{', close: '}'}, {open: '[', close: ']'}, {open: '(', close: ')'}],
        });
        resolve(monaco);
      }, reject);
    }
    if (globalThis.require?.config) {
      loadEditor();
      return;
    }
    const loader = document.createElement('script');
    loader.src = '/vendor/monaco/loader.js';
    loader.onload = loadEditor;
    loader.onerror = () => reject(new Error('无法加载本地 Monaco 编辑器'));
    document.head.append(loader);
  });
  return dependency;
}

export class LatexEditor {
  constructor(host, {onChange, onForward, onSave}) {
    this.host = host;
    this.ready = monacoReady().then(monaco => {
      this.monaco = monaco;
      this.editor = monaco.editor.create(host, {
        theme: 'vs-dark', automaticLayout: true, model: null,
        wordWrap: 'on', minimap: {enabled: false}, folding: false,
        fontFamily: '"SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
        fontSize: 12, lineHeight: 24, padding: {top: 12, bottom: 12},
        scrollBeyondLastLine: false, ariaLabel: 'LaTeX 源码编辑器',
        readOnly: Boolean(this.readOnly),
        renderWhitespace: 'selection', accessibilitySupport: 'auto',
      });
      this.editor.onDidChangeModelContent(() => onChange?.(this.editor.getValue(), this.file));
      function bindings(key) {
        return [monaco.KeyMod.CtrlCmd | key];
      }
      this.editor.addAction({
        id: 'paperstudio-save', label: '保存源码',
        keybindings: bindings(monaco.KeyCode.KeyS),
        run: () => onSave?.(),
      });
      this.editor.addAction({
        id: 'paperstudio-forward', label: '定位到 PDF',
        keybindings: bindings(monaco.KeyCode.F4),
        run: () => {
          const cursor = this.editor.getPosition();
          if (cursor && this.file) return onForward?.({file: this.file.path, line: cursor.lineNumber, column: cursor.column});
        },
      });
    });
  }

  async setFile(file) {
    await this.ready;
    const current = this.editor.getModel();
    if (this.file?.path === file.path && current?.getValue() === file.text) {
      this.file = file;
      return;
    }
    const state = this.file?.path === file.path ? this.editor.saveViewState() : null;
    this.file = file;
    const language = /\.(tex|sty|cls|bib|ltx)$/i.test(file.path) ? 'paperstudio-latex' : 'plaintext';
    this.editor.setModel(this.monaco.editor.createModel(file.text, language));
    if (state) this.editor.restoreViewState(state);
    current?.dispose();
    this.editor.layout();
  }

  getValue() {
    return this.editor?.getModel()?.getValue() ?? '';
  }

  setReadOnly(value) {
    this.readOnly = value;
    this.editor?.updateOptions({readOnly: value});
  }

  async reveal({line = 1, column = 1, start, end}) {
    await this.ready;
    const model = this.editor.getModel();
    if (!model) return;
    if (Number.isInteger(start) && Number.isInteger(end) && end > start) {
      const first = model.getPositionAt(start);
      const last = model.getPositionAt(end);
      const selection = new this.monaco.Selection(first.lineNumber, first.column, last.lineNumber, last.column);
      this.editor.setSelection(selection);
      this.editor.revealRangeInCenter(selection);
    } else {
      const position = model.validatePosition({lineNumber: line, column: Math.max(1, column)});
      this.editor.setPosition(position);
      this.editor.revealPositionInCenter(position);
    }
    this.editor.focus();
  }

  layout() {
    this.editor?.layout();
  }
}
