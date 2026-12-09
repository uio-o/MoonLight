import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'

import Drawer from '../drawer/Drawer.vue'
import Dialog from '../dialog/Dialog.vue'

const mountedApps: Array<{ app: App, root: HTMLElement }> = []

function mountDrawer(
  props: Partial<InstanceType<typeof Drawer>['$props']> & { open: boolean },
  onClose: () => void,
  renderContent = () => h('p', { class: 'drawer-body' }, 'content'),
) {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () => h(Drawer, { ...props, onClose }, renderContent),
  })
  app.mount(root)
  mountedApps.push({ app, root })
  return root
}

afterEach(() => {
  for (const { app, root } of mountedApps.splice(0)) {
    app.unmount()
    root.remove()
  }
  document.body.innerHTML = ''
})

describe('Drawer', () => {
  it('teleports the panel to body only while open', async () => {
    const open = ref(false)
    const app = createApp({
      render: () => h(Drawer, { open: open.value }, () => 'body'),
    })
    const root = document.createElement('div')
    document.body.appendChild(root)
    app.mount(root)
    mountedApps.push({ app, root })

    expect(document.body.querySelector('.drawer-panel')).toBeNull()
    open.value = true
    await nextTick()
    expect(document.body.querySelector('.drawer-panel')?.textContent).toBe('body')
  })

  it('emits close on backdrop click unless disabled', async () => {
    let closed = 0
    mountDrawer({ open: true }, () => { closed += 1 })
    await nextTick()
    const backdrop = document.body.querySelector('[data-drawer-backdrop]') as HTMLElement
    backdrop.click()
    expect(closed).toBe(1)

    document.body.innerHTML = ''
    mountDrawer({ open: true, closeOnBackdrop: false }, () => { closed += 1 })
    await nextTick()
    const blockedBackdrop = document.body.querySelector('[data-drawer-backdrop]') as HTMLElement
    blockedBackdrop.click()
    expect(closed).toBe(1)
  })

  it('emits close on Escape', async () => {
    let closed = 0
    mountDrawer({ open: true }, () => { closed += 1 })
    await nextTick()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closed).toBe(1)
  })

  it('retains the default Escape behavior on a focused input', () => {
    const close = vi.fn()
    mountDrawer({ open: true }, close, () => h('input', { type: 'number' }))
    const input = document.querySelector('input')!
    input.focus()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(close).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(input)
  })

  it('allows Escape from its own inputs while a later dialog has priority', async () => {
    const closeDrawer = vi.fn()
    const closeDialog = vi.fn()
    mountDrawer({ open: true, closeOnEscapeFromInput: true }, closeDrawer, () => h('input', { id: 'drawer-input' }))
    const root = document.createElement('div')
    document.body.appendChild(root)
    const dialogOpen = ref(true)
    const app = createApp({ render: () => h(Dialog, {
      modelValue: dialogOpen.value,
      'onUpdate:modelValue': () => { dialogOpen.value = false; closeDialog() },
    }, () => [h('input', { id: 'dialog-input' }), h('button', { id: 'dialog-button' }, 'Close')]) })
    app.mount(root)
    mountedApps.push({ app, root })

    const dialogInput = document.querySelector<HTMLInputElement>('#dialog-input')!
    dialogInput.focus()
    dialogInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closeDrawer).not.toHaveBeenCalled()
    expect(closeDialog).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(dialogInput)

    const dialogButton = document.querySelector<HTMLButtonElement>('#dialog-button')!
    dialogButton.focus()
    dialogButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closeDialog).toHaveBeenCalledOnce()
    expect(closeDrawer).not.toHaveBeenCalled()

    await nextTick()
    const drawerInput = document.querySelector<HTMLInputElement>('#drawer-input')!
    drawerInput.focus()
    drawerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closeDrawer).toHaveBeenCalledOnce()
  })

  it('applies width, layout and panel overrides', async () => {
    mountDrawer({ open: true, width: 'sm:w-[800px]', layout: 'column', panelClass: 'bg-background' }, () => {})
    await nextTick()
    const panel = document.body.querySelector('.drawer-panel') as HTMLElement
    expect(panel.classList.contains('sm:w-[800px]')).toBe(true)
    expect(panel.classList.contains('flex-col')).toBe(true)
    expect(panel.classList.contains('overflow-y-auto')).toBe(false)
    expect(panel.classList.contains('bg-background')).toBe(true)
    expect(panel.classList.contains('bg-card')).toBe(false)
  })
})
