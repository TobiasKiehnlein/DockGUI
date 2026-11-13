import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/** shadcn-vue's class helper. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
