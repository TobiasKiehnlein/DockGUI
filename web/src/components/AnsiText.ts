import { h, type FunctionalComponent } from 'vue'
import type { Segment } from '@/lib/text.ts'

/** Styled runs as ordinary inline elements. */
export const AnsiText: FunctionalComponent<{ segments: Segment[] }> = (props) =>
  props.segments.map((s) => {
    const style = {
      color: s.color,
      fontWeight: s.bold ? 500 : undefined,
      opacity: s.dim ? 0.65 : undefined,
      fontStyle: s.italic ? 'italic' : undefined,
      textDecoration: s.underline ? 'underline' : undefined,
    }
    const styled = s.color || s.bold || s.dim || s.italic || s.underline
    if (!styled && !s.mark && !s.level) return s.text
    return h(s.mark ? 'mark' : 'span', { class: s.level, style: styled ? style : undefined }, s.text)
  })
AnsiText.props = ['segments']
