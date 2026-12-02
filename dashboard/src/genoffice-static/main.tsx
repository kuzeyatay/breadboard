import { createRoot } from 'react-dom/client'
import { htmlLang } from '@genoffice/i18n'
import { installScreenTips } from '@genoffice/ui'
import { App } from '@/vendor/genoffice/docs/src/renderer/App'
import { LocaleProvider, setModuleLang } from '@/vendor/genoffice/docs/src/renderer/i18n/locale'
import { strings } from '@/vendor/genoffice/docs/src/renderer/i18n/strings'
import { installGenOfficeBridge } from '@/app/genoffice-docs/[artifactId]/genoffice-bridge'
import '@/vendor/genoffice/ui/src/tokens.css'
import '@/vendor/genoffice/ui/src/screentip.css'
import '@/vendor/genoffice/ui/src/color-picker.css'
import '@/vendor/genoffice/ui/src/dropdown.css'
import '@/vendor/genoffice/docs/src/renderer/styles.css'
import '@/vendor/genoffice/docs/src/renderer/fonts/fonts.css'
import '@/app/genoffice-docs/genoffice-host.css'

const params = new URLSearchParams(window.location.search)
const artifactId = params.get('artifactId')?.trim() ?? ''
const conversationId = params.get('conversationId')?.trim() ?? ''
const gardenId = params.get('gardenId')?.trim() ?? ''
const fileId = params.get('fileId')?.trim() ?? ''
const libraryFile = gardenId && fileId ? { gardenId, fileId } : undefined
const version = Number(params.get('version') ?? '0')
const readOnly = params.get('mode') === 'preview'
const root = document.getElementById('root')
const autoSaveDefaultVersionKey = 'breadboard.genoffice.autoSaveDefaultVersion'
const autoSaveDefaultVersion = '1'
const storedTheme = localStorage.getItem('breadboard:theme')
const initialTheme = storedTheme === 'dark' ? 'dark' : 'light'

if (!root || (!libraryFile && (!artifactId || !conversationId))) {
  document.body.textContent = 'This editor link is missing its artifact conversation.'
} else {
  // Use Breadboard's sentence punctuation for the embedded editor's messages.
  for (const locale of Object.values(strings)) {
    for (const key of [
      'aiGroupWorking', 'appChecking', 'appCommentPlaceholder', 'appExportingPdf',
      'appMixedExportOpening', 'appPrintProgress', 'appPrintRendering', 'appReplyPlaceholder',
      'appStartOpening', 'appWaitingBrowserLogin', 'ribbonLoading', 'ribbonProcessing',
    ] as const) {
      locale[key] = locale[key].replace(/(?:…+|\.{3,})$/, '.')
    }
  }
  document.documentElement.setAttribute('data-theme', initialTheme)
  installGenOfficeBridge({
    artifactId,
    conversationId,
    initialVersion: Number.isInteger(version) ? version : 0,
    initialTheme,
    libraryFile,
  })
  if (!readOnly) {
    localStorage.setItem('aidocs.showAi', libraryFile ? '0' : '1')
    if (localStorage.getItem(autoSaveDefaultVersionKey) !== autoSaveDefaultVersion) {
      localStorage.setItem('aidocs.autoSave', '1')
      localStorage.setItem(autoSaveDefaultVersionKey, autoSaveDefaultVersion)
    }
  }
  setModuleLang('en')
  document.documentElement.lang = htmlLang('en')
  installScreenTips()
  createRoot(root).render(
    <LocaleProvider initial="en">
      <App readOnly={readOnly}
        onDirtyChange={libraryFile ? dirty => window.parent.postMessage({ type: 'breadboard:genoffice-file-dirty', fileId, dirty }, window.location.origin) : undefined}
        onAskAi={libraryFile ? instruction => window.parent.postMessage({ type: 'breadboard:genoffice-file-chat', fileId, instruction }, window.location.origin) : undefined} />
    </LocaleProvider>,
  )
}
