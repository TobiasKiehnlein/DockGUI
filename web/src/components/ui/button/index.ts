import type { VariantProps } from "class-variance-authority"
import { cva } from "class-variance-authority"

export { default as Button } from "./Button.vue"

// The mockup's button classes (see style.css), under shadcn-vue's variant names.
export const buttonVariants = cva("btn inline-flex items-center justify-center gap-2", {
  variants: {
    variant: { default: "primary", outline: "", destructive: "danger", ghost: "quiet" },
    size: { default: "", sm: "small" },
  },
  defaultVariants: { variant: "default", size: "default" },
})
export type ButtonVariants = VariantProps<typeof buttonVariants>
