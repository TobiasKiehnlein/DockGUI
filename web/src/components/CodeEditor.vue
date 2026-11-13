<script setup lang="ts">
// A thin wrapper around CodeMirror, themed from the page's CSS variables so it follows light and dark.
import { yaml } from '@codemirror/lang-yaml'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { setDiagnostics } from '@codemirror/lint'
import { Prec } from '@codemirror/state'
import { Decoration, EditorView, keymap, MatchDecorator, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { basicSetup } from 'codemirror'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps<{ yaml?: boolean; errorLine?: number; errorMessage?: string; label: string }>()
const emit = defineEmits<{ save: [] }>()
const text = defineModel<string>({ required: true })

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px', color: 'var(--ink)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.7', paddingBottom: '14px' },
  '.cm-content': { caretColor: 'var(--ink)', padding: '2px 0' },
  '.cm-line': { padding: '0 16px 0 4px' },
  '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--faint)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 16px', minWidth: '2.6em' },
  '.cm-foldGutter': { display: 'none !important' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '&.cm-focused .cm-activeLine': { backgroundColor: 'var(--line)' },
  '&.cm-focused .cm-activeLineGutter': { color: 'var(--ink)' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--blue) 22%, transparent)',
  },
  '.cm-selectionMatch': { backgroundColor: 'var(--hl)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--blue-soft)', outline: 'none' },
  '.cm-variable, .cm-variable span': { color: 'var(--violet)' },
  '.cm-tooltip': { background: 'var(--pop)', border: '1px solid var(--card-edge)', borderRadius: '10px', backdropFilter: 'blur(18px)', color: 'var(--ink)' },
  '.cm-panels': { background: 'var(--line)', color: 'var(--ink)', border: 'none' },
  '.cm-textfield, .cm-button': { background: 'var(--field)', border: '1px solid var(--card-edge)', borderRadius: '8px', color: 'var(--ink)', backgroundImage: 'none' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--err)', textUnderlineOffset: '3px' },
})

// The mockup's colours: keys blue, values slate, ${VARIABLES} violet.
const highlight = HighlightStyle.define([
  { tag: [t.propertyName, t.definition(t.propertyName), t.keyword], color: 'var(--blue-text)' },
  { tag: [t.string, t.content, t.attributeValue], color: 'var(--code-str)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--violet)' },
  { tag: [t.comment, t.meta], color: 'var(--faint)' },
])

const variables = new MatchDecorator({ regexp: /\$\{[^}\n]+\}/g, decoration: Decoration.mark({ class: 'cm-variable' }) })
const variableMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = variables.createDeco(view)
    }
    update(update: ViewUpdate) {
      this.decorations = variables.updateDeco(update, this.decorations)
    }
  },
  { decorations: (plugin) => plugin.decorations },
)

const host = ref<HTMLElement>()
let view: EditorView | undefined

function showError() {
  if (!view) return
  const line = props.errorLine ? view.state.doc.line(Math.min(props.errorLine, view.state.doc.lines)) : null
  const diagnostics = line ? [{ from: line.from, to: line.to, severity: 'error' as const, message: props.errorMessage ?? '' }] : []
  view.dispatch(setDiagnostics(view.state, diagnostics))
}

onMounted(() => {
  view = new EditorView({
    parent: host.value!,
    doc: text.value,
    extensions: [
      // Above the defaults, so the browser's "save page" never opens.
      Prec.highest(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (emit('save'), true) }])),
      basicSetup,
      props.yaml ? yaml() : [],
      syntaxHighlighting(highlight),
      variableMarks,
      theme,
      EditorView.lineWrapping, // long lines wrap, so the translucent gutter never has text sliding under it
      EditorView.contentAttributes.of({ 'aria-label': props.label }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) text.value = update.state.doc.toString()
      }),
    ],
  })
  showError()
})
onBeforeUnmount(() => view?.destroy())

// The file was reloaded from disk.
watch(text, (value) => {
  if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
})
watch(() => [props.errorLine, props.errorMessage], showError)
</script>

<template>
  <div ref="host" class="min-h-0 flex-1 overflow-hidden"></div>
</template>
