import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/jetbrains-mono/latin-400.css'
import '@fontsource/jetbrains-mono/latin-ext-400.css'
import './styles.css'
import { ApprovalView } from '@/components/blocks/approval-view'
import { demoApproval } from '@/lib/demo-approval'
import { I18nProvider } from '@/lib/i18n'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark'
const lang = params.get('lang') === 'tr' ? 'tr' : 'en'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider pref={lang}>
      <ApprovalView api={window.approval ?? demoApproval()} />
    </I18nProvider>
  </StrictMode>
)
