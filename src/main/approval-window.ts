import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'path'
import type { ApprovalChoice } from '@shared/mcp'
import { getSettings } from './store'
import { appIcon } from './icon'
import type { Approvals } from './approvals'

const CHOICES: ApprovalChoice[] = ['deny', 'once', 'grant-15m', 'grant-1h', 'always']

/**
 * The window that asks the user about agent commands. It is separate from the main window on purpose: it has its own page
 * and its own tiny preload, and answers are only accepted from it, so nothing shown elsewhere in the app can approve.
 */
export class ApprovalWindow {
  private win: BrowserWindow | null = null

  constructor(
    private readonly approvals: () => Approvals,
    private readonly lang: () => 'en' | 'tr'
  ) {
    const mine = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
      !!this.win && !this.win.isDestroyed() && e.sender === this.win.webContents && e.senderFrame === this.win.webContents.mainFrame
    ipcMain.handle('approval:list', (e) => (mine(e) ? this.approvals().views() : []))
    ipcMain.on('approval:answer', (e, id: unknown, choice: unknown) => {
      if (!mine(e) || typeof id !== 'string' || !CHOICES.includes(choice as ApprovalChoice)) return
      this.approvals().answer(id, choice as ApprovalChoice)
    })
  }

  /** Opens, refreshes or closes the window so that it matches the open questions. */
  sync(): void {
    const views = this.approvals().views()
    if (!views.length) {
      const w = this.win
      this.win = null // before destroy, so that closing is not taken for an answer
      if (w && !w.isDestroyed()) w.destroy()
      return
    }
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('approval:update', views)
    else this.open()
  }

  focus(): void {
    if (!this.win || this.win.isDestroyed()) return
    this.win.show()
    this.win.focus()
  }

  private open(): void {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const width = Math.min(620, area.width)
    const height = Math.min(420, area.height)
    const w = new BrowserWindow({
      width,
      height,
      minWidth: 460,
      minHeight: 340,
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y + (area.height - height) / 3),
      title: this.lang() === 'tr' ? 'Onay gerekiyor · Server Monitor' : 'Approval needed · Server Monitor',
      icon: appIcon(256),
      backgroundColor: '#000000',
      show: false,
      alwaysOnTop: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: join(__dirname, '../preload/approval.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    })
    this.win = w
    w.setMenuBarVisibility(false)
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (e) => e.preventDefault())

    // whatever goes wrong with the window, the answer is "no"
    const gone = (): void => {
      if (this.win !== w) return
      this.win = null
      this.approvals().denyAll()
      if (!w.isDestroyed()) w.destroy()
    }
    w.on('closed', gone)
    w.webContents.on('render-process-gone', gone)
    w.webContents.on('did-fail-load', gone)
    // do not take the keyboard from what the user is typing right now
    w.once('ready-to-show', () => w.showInactive())

    const query = { lang: this.lang(), theme: getSettings().theme }
    const dev = process.env['ELECTRON_RENDERER_URL']
    if (dev) void w.loadURL(`${dev}/approval.html?${new URLSearchParams(query)}`)
    else void w.loadFile(join(__dirname, '../renderer/approval.html'), { query })
  }
}
