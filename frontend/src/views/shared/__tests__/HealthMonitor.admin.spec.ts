import { afterEach, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import HealthMonitor from '../HealthMonitor.vue'

vi.mock('@/features/health-monitor/TrafficHealthPanel.vue', () => ({
  default: defineComponent({ setup: () => () => h('div', { 'data-test': 'traffic-panel' }, '流量健康面板') }),
}))
vi.mock('@/features/providers/components/HealthMonitorCard.vue', () => ({ default: defineComponent({ setup: () => () => h('div', '旧端点卡片') }) }))
vi.mock('@/features/providers/components/ModelHealthMonitorCard.vue', () => ({ default: defineComponent({ setup: () => () => h('div', '旧模型卡片') }) }))
vi.mock('@/features/providers/components/ProviderHealthMonitorCard.vue', () => ({ default: defineComponent({ setup: () => () => h('div', '旧提供商卡片') }) }))
vi.mock('@/features/providers/components/HealthMonitorDetailDrawer.vue', () => ({ default: defineComponent({ setup: () => () => h('div') }) }))
const mounted: Array<{ app: App; root: HTMLElement }> = []
afterEach(() => { for (const { app, root } of mounted.splice(0)) { app.unmount(); root.remove() } })
async function mount(path: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:pathMatch(.*)*', component: defineComponent({ setup: () => () => h('div') }) }] })
  await router.push(path)
  await router.isReady()
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(HealthMonitor)
  app.use(router).mount(root)
  mounted.push({ app, root })
  await nextTick()
  return root
}
it('renders traffic health and all three monitor perspectives on the admin health-monitor page', async () => {
  const root = await mount('/admin/health-monitor')
  expect(root.querySelector('[data-test=traffic-panel]')).toBeTruthy()
  expect(root.textContent).toContain('旧端点卡片')
  expect(root.textContent).toContain('旧模型卡片')
  expect(root.textContent).toContain('旧提供商卡片')
})
it('keeps only endpoint and model health on the user endpoint-status page', async () => {
  const root = await mount('/dashboard/endpoint-status')
  expect(root.querySelector('[data-test=traffic-panel]')).toBeNull()
  expect(root.textContent).toContain('旧端点卡片')
  expect(root.textContent).toContain('旧模型卡片')
  expect(root.textContent).not.toContain('旧提供商卡片')
})
