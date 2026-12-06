// Vendored from simstudioai/sim (Apache-2.0) — apps/sim/lib/execution/languages.ts; adapted for Breadboard.
/**
 * Supported code execution languages
 */
export const CodeLanguage = {
  JavaScript: 'javascript',
  Python: 'python',
  Shell: 'shell',
} as const
export type CodeLanguage = (typeof CodeLanguage)[keyof typeof CodeLanguage]

/**
 * Type guard to check if a string is a valid CodeLanguage
 */
export function isValidCodeLanguage(value: string): value is CodeLanguage {
  return Object.values(CodeLanguage).includes(value as CodeLanguage)
}

/**
 * Get language display name
 */
export function getLanguageDisplayName(language: CodeLanguage): string {
  switch (language) {
    case CodeLanguage.JavaScript:
      return 'JavaScript'
    case CodeLanguage.Python:
      return 'Python'
    case CodeLanguage.Shell:
      return 'Shell'
    default:
      return language
  }
}

/**
 * Default language for code execution
 */
export const DEFAULT_CODE_LANGUAGE = CodeLanguage.JavaScript
