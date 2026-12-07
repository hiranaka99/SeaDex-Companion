import { createContext } from 'react'

/**
 * Whether the settings draft holds unsaved changes. Read through context, so when the first keystroke makes the draft
 * unsaved only the parts that show it re-render, not the memoized panels around them.
 */
export const UnsavedChanges = createContext(false)
