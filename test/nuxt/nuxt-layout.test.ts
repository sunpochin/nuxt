/// <reference path="../fixtures/basic/.nuxt/nuxt.d.ts" />

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSSRApp, mergeProps, renderSlot, withCtx } from 'vue'
import type { ComponentInternalInstance } from 'vue'
import { renderToString, ssrRenderAttrs, ssrRenderComponent, ssrRenderSlot } from 'vue/server-renderer'

import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { VueWrapper } from '@vue/test-utils'
import { flushPromises, mount } from '@vue/test-utils'
import { NuxtLayout, NuxtPage } from '#components'
import layouts from '#build/layouts.mjs'
import type { RouteLocationNormalizedLoaded } from 'vue-router'
import { useRoute } from '#app/composables/router'
import { resolveLayoutName, useLayout } from '#app/composables/layout'
import { withAllowedLogsAsync } from '../capture-console.ts'

describe('NuxtLayout', () => {
  let router: ReturnType<typeof useRouter>
  let resolveDeferredPage: () => void

  let routeChanges = 0
  let renders: Record<string, number> = {}
  let setups: Record<string, number> = {}
  let el: VueWrapper

  const addedLayouts = ['layout-1', 'layout-2']
  const addedPages = ['no-layout', 'layout-1', 'layout-2', 'layout-2-deferred', 'deferred']

  beforeAll(async () => {
    router = useRouter()
    for (const layout of addedLayouts) {
      layouts[layout] = defineComponent({
        setup (_, ctx) {
          const route = useRoute()
          watch(() => route.path, () => routeChanges++, { immediate: true })
          const fixed = route.path

          const key = `[layout] ${layout}`
          setups[key] ??= 0
          setups[key]++

          return () => {
            renders[key] ??= 0
            renders[key]++

            // console.log([
            //   `'${layout}' layout`,
            //   'Current route: ' + route.path + ` (initialised at: ${fixed})`,
            // ])

            return h('div', {}, [
              h('h1', `'${layout}' layout`),
              h('h2', 'Current route: ' + route.path + ` (initialised at: ${fixed})`),
              ...ctx.slots.default?.() || [],
            ])
          }
        },
      })
    }
    for (const page of addedPages) {
      router.addRoute({
        name: page,
        path: `/${page}`,
        meta: {
          // @ts-expect-error dynamically-added layout is not typed
          layout: ['layout-1', 'layout-2'].find(l => page.startsWith(l)),
        },
        component: defineComponent({
          name: 'layout-slug',
          async setup () {
            const route = useRoute()
            if (page.includes('deferred')) {
              await new Promise<void>((resolve) => {
                resolveDeferredPage = resolve
              })
            } else {
              await Promise.resolve()
            }

            const key = `[page] ${page}`
            setups[key] ??= 0
            setups[key]++

            return () => {
              renders[key] ??= 0
              renders[key]++

              // console.log([`${key} Current route: ` + route.path])
              return h('h3', 'Current route: ' + route.path)
            }
          },
        }),
      })
    }

    el = await mountSuspended({ setup: () => () => h(NuxtLayout, {}, { default: () => h(NuxtPage) }) })
  })

  beforeEach(() => {
    routeChanges = 0
    renders = {}
    setups = {}
  })

  afterAll(() => {
    el.unmount()
    for (const layout of addedLayouts) {
      delete layouts[layout]
    }
    for (const page of addedPages) {
      router.removeRoute(page)
    }
  })

  it('should have access to route when initially loading', async () => {
    expect.soft(el.html()).toMatchInlineSnapshot(`"<div>catchall</div>"`)

    // accesses layout of _new_ path when layout is loaded in a route change
    await navigateTo('/layout-1')
    await flushPromises()

    expect.soft(routeChanges).toBe(1)
    expect.soft(renders).toMatchInlineSnapshot(`
      {
        "[layout] layout-1": 1,
        "[page] layout-1": 1,
      }
    `)
    expect.soft(el.html()).toMatchInlineSnapshot(`
      "<div>
        <h1>'layout-1' layout</h1>
        <h2>Current route: /layout-1 (initialised at: /layout-1)</h2>
        <h3>Current route: /layout-1</h3>
      </div>"
    `)

    // does not rerender layout when switching pages
    await navigateTo('/layout-2-deferred')
    await flushPromises()

    // TODO: avoid secondary rerender
    expect.soft(routeChanges).toBe(2 /* should be 1 */)
    expect.soft(renders).toMatchInlineSnapshot(`
      {
        "[layout] layout-1": ${2 /* should be 1 */},
        "[layout] layout-2": 1,
        "[page] layout-1": 1,
      }
    `)
    expect.soft(el.html()).toMatchInlineSnapshot(`
      "<div>
        <h1>'layout-1' layout</h1>
        <h2>Current route: /layout-1 (initialised at: /layout-1)</h2>
        <h3>Current route: /layout-1</h3>
      </div>"
    `)
    resolveDeferredPage()
    await flushPromises()
    expect.soft(renders).toMatchInlineSnapshot(`
      {
        "[layout] layout-1": 2,
        "[layout] layout-2": 1,
        "[page] layout-1": 1,
        "[page] layout-2-deferred": 1,
      }
    `)
    expect.soft(el.html()).toMatchInlineSnapshot(`
      "<div>
        <h1>'layout-2' layout</h1>
        <h2>Current route: /layout-2-deferred (initialised at: /layout-2-deferred)</h2>
        <h3>Current route: /layout-2-deferred</h3>
      </div>"
    `)
    expect.soft(routeChanges).toBe(2)

    // route only updates in layout in the new suspense fork, not the old one
    await navigateTo('/layout-2')
    await nextTick()
    await flushPromises()
    expect.soft(el.html()).toMatchInlineSnapshot(`
      "<div>
        <h1>'layout-2' layout</h1>
        <h2>Current route: /layout-2 (initialised at: /layout-2-deferred)</h2>
        <h3>Current route: /layout-2</h3>
      </div>"
    `)
    expect.soft(renders).toMatchInlineSnapshot(`
      {
        "[layout] layout-1": 2,
        "[layout] layout-2": 3,
        "[page] layout-1": 1,
        "[page] layout-2": 2,
        "[page] layout-2-deferred": 1,
      }
    `)
    expect.soft(routeChanges).toBe(3)
  })

  it('should update NuxtPage when nested NuxtLayout has name=false', async () => {
    // Test for https://github.com/nuxt/nuxt/issues/34074
    // Mount component with nested layouts where inner layout has name=false
    const nestedEl = await mountSuspended({
      // @ts-expect-error dynamically-added layout is not typed
      setup: () => () => h(NuxtLayout, { name: 'layout-1' }, {
        default: () => h(NuxtLayout, { name: false }, {
          default: () => h(NuxtPage),
        }),
      }),
    })

    await navigateTo('/layout-1')
    await flushPromises()

    // Check that the page content shows the current route
    expect.soft(nestedEl.find('h3').text()).toBe('Current route: /layout-1')

    await navigateTo('/layout-2')
    await flushPromises()

    // Page content (h3) should update even with name=false on inner layout
    expect.soft(nestedEl.find('h3').text()).toBe('Current route: /layout-2')

    nestedEl.unmount()
  })

  it('should not block navigation when name is overridden to the current meta layout', async () => {
    const override = ref<string | undefined>(undefined)
    const overrideEl = await mountSuspended({
      // @ts-expect-error dynamically-added layout is not typed
      setup: () => () => h(NuxtLayout, { name: override.value }, { default: () => h(NuxtPage) }),
    })

    await navigateTo('/layout-1')
    await flushPromises()
    expect.soft(overrideEl.find('h3').text()).toBe('Current route: /layout-1')

    override.value = 'layout-1'
    await nextTick()

    await navigateTo('/no-layout')
    await flushPromises()
    expect.soft(overrideEl.find('h1').text()).toBe(`'layout-1' layout`)
    expect.soft(overrideEl.find('h3').text()).toBe('Current route: /no-layout')

    overrideEl.unmount()
  })

  it.todo('should not change layout before child page resolves', async () => {
    await navigateTo('/layout-1')
    await flushPromises()

    // does not update route used in layout until page switch has finished
    await navigateTo('/deferred')
    await flushPromises()
    expect.soft(el.html()).toMatchInlineSnapshot(`
      "<div>
        <h1>'layout-1' layout</h1>
        <h2>Current route: /layout-1 (initialised at: /layout-1)</h2>
        <h3>Current route: /layout-1</h3>
      </div>"
    `)

    resolveDeferredPage()
    await flushPromises()
    expect.soft(el.html()).toMatchInlineSnapshot(`"<h3>Current route: /deferred</h3>"`)
  })
})

describe('layout switching', () => {
  // #13309
  it('does not cause TypeError: Cannot read properties of null', async () => {
    const router = useRouter()
    const consoleError = vi.spyOn(console, 'error')

    layouts['layout-async'] = defineAsyncComponent(() => Promise.resolve(defineComponent({
      setup: (_, ctx) => () => h('div', [h('h1', 'async layout'), ...ctx.slots.default?.() || []]),
    })))
    router.addRoute({
      name: 'layout-switch-start',
      path: '/layout-switch-start',
      // @ts-expect-error dynamically-added layout is not typed
      meta: { layout: 'layout-async' },
      component: defineComponent({
        setup: () => () => h('div', 'start'),
      }),
    })
    router.addRoute({
      name: 'layout-switch-end',
      path: '/layout-switch-end',
      component: defineComponent({
        setup: () => () => h('div', { id: 'end' }),
      }),
    })

    const el = await mountSuspended({
      setup: () => () => h(NuxtLayout, {}, { default: () => h(NuxtPage) }),
    })

    await navigateTo('/layout-switch-start')
    await flushPromises()
    expect(el.html()).toContain('async layout')

    await navigateTo('/layout-switch-end')
    await flushPromises()
    expect(el.html()).toContain('id="end"')
    expect(consoleError).not.toHaveBeenCalled()

    consoleError.mockRestore()
    el.unmount()
    router.removeRoute('layout-switch-start')
    router.removeRoute('layout-switch-end')
    delete layouts['layout-async']
  })

  // #37286
  it('does not render the destination page in a `layout: false` fork while the new async layout is pending', async () => {
    const router = useRouter()
    let resolveLayout!: () => void
    const renderedRoutes: string[] = []

    layouts['layout-deferred-async'] = defineComponent({
      async setup (_, ctx) {
        await new Promise<void>((resolve) => {
          resolveLayout = resolve
        })
        return () => h('div', { class: 'async-layout' }, ctx.slots.default?.())
      },
    })
    router.addRoute({
      name: 'no-layout-start',
      path: '/no-layout-start',
      meta: { layout: false },
      component: defineComponent({
        setup: () => () => h('div', { id: 'start' }),
      }),
    })
    router.addRoute({
      name: 'no-layout-second',
      path: '/no-layout-second',
      meta: { layout: false },
      component: defineComponent({
        setup: () => () => h('div', { id: 'second' }),
      }),
    })
    router.addRoute({
      name: 'other-layout-end',
      path: '/other-layout-end',
      // @ts-expect-error dynamically-added layout is not typed
      meta: { layout: 'layout-deferred-async' },
      component: defineComponent({
        setup: () => () => h('div', { id: 'end' }),
      }),
    })

    const el = await mountSuspended({
      setup: () => () => h(NuxtLayout, {}, {
        default: () => h(NuxtPage, {}, {
          default: ({ Component, route }: { Component: ReturnType<typeof defineComponent>, route: RouteLocationNormalizedLoaded }) => {
            renderedRoutes.push(route.path)
            return h(Component)
          },
        }),
      }),
    })

    try {
      await navigateTo('/no-layout-start')
      await flushPromises()
      expect(el.html()).toContain('id="start"')

      await navigateTo('/no-layout-second')
      await flushPromises()
      expect(el.html()).toContain('id="second"')

      renderedRoutes.length = 0
      await navigateTo('/other-layout-end')
      await flushPromises()
      expect(el.html()).toContain('id="second"')
      expect(renderedRoutes).not.toContain('/other-layout-end')

      resolveLayout()
      await flushPromises()
      expect(el.html()).toContain('async-layout')
      expect(el.html()).toContain('id="end"')
      expect(renderedRoutes).toContain('/other-layout-end')
    } finally {
      el.unmount()
      router.removeRoute('no-layout-start')
      router.removeRoute('no-layout-second')
      router.removeRoute('other-layout-end')
      delete layouts['layout-deferred-async']
    }
  })
})

describe('layout hydration', () => {
  it('should release the hydration guard when unmounted before its suspense resolves', () => withAllowedLogsAsync(async () => {
    const nuxtApp = useNuxtApp()
    const done = vi.fn()
    const deferHydration = vi.spyOn(nuxtApp, 'deferHydration').mockReturnValue(done)

    layouts['layout-pending'] = defineAsyncComponent(() => new Promise(() => {}))

    const el = nuxtApp.runWithContext(() => mount({
      setup: () => () => h(NuxtLayout, { name: 'layout-pending' }),
    }))
    await flushPromises()

    expect(done).not.toHaveBeenCalled()

    el.unmount()
    await flushPromises()

    expect(done).toHaveBeenCalled()

    deferHydration.mockRestore()
    delete layouts['layout-pending']
  }, [/^\[Vue warn\]: injection "Symbol\(route\)" not found\./]))
})

describe('layout transition', () => {
  it('should dispose head entries of the leaving page when switching layout to a suspended page', async () => {
    const router = useRouter()
    const nuxtApp = useNuxtApp()
    const head = nuxtApp.runWithContext(() => injectHead())
    const titles = () => [...head.entries.values()].map(entry => entry.input?.title)

    for (const layout of ['head-layout-a', 'head-layout-b']) {
      layouts[layout] = defineComponent({
        setup: (_, ctx) => () => h('div', { class: layout }, ctx.slots.default?.()),
      })
    }
    const meta = (layout: string) => ({
      layout,
      layoutTransition: { name: 'layout', mode: 'out-in' as const, duration: 10 },
      pageTransition: { name: 'page', mode: 'out-in' as const, duration: 10 },
    })
    router.addRoute({
      name: 'head-layout-a',
      path: '/head-layout-a',
      // @ts-expect-error dynamically-added layout is not typed
      meta: meta('head-layout-a'),
      component: defineComponent({
        setup () {
          useHead({ title: 'Page A' })
          return () => h('div', 'Page A')
        },
      }),
    })
    router.addRoute({
      name: 'head-layout-b',
      path: '/head-layout-b',
      // @ts-expect-error dynamically-added layout is not typed
      meta: meta('head-layout-b'),
      component: defineComponent({
        async setup () {
          await new Promise(resolve => setTimeout(resolve, 10))
          return () => h('div', 'Page B')
        },
      }),
    })

    const el = await mountSuspended({
      setup: () => () => h(NuxtLayout, {}, { default: () => h(NuxtPage) }),
    }, { global: { stubs: { transition: false } } })

    await navigateTo('/head-layout-a')
    await flushPromises()
    await expect.poll(titles).toContain('Page A')

    await navigateTo('/head-layout-b')
    await flushPromises()
    await expect.poll(() => el.html()).toContain('Page B')

    await expect.poll(titles).not.toContain('Page A')

    el.unmount()
    router.removeRoute('head-layout-a')
    router.removeRoute('head-layout-b')
    delete layouts['head-layout-a']
    delete layouts['head-layout-b']
  })

  it('should settle the page transition when switching layout to a suspended page without a layout transition', async () => {
    const router = useRouter()
    const nuxtApp = useNuxtApp()

    for (const layout of ['settle-layout-a', 'settle-layout-b']) {
      layouts[layout] = defineComponent({
        setup: (_, ctx) => () => h('div', { class: layout }, ctx.slots.default?.()),
      })
    }
    router.addRoute({
      name: 'settle-layout-a',
      path: '/settle-layout-a',
      // @ts-expect-error dynamically-added layout is not typed
      meta: { layout: 'settle-layout-a' },
      component: defineComponent({
        setup: () => () => h('div', 'Page A'),
      }),
    })
    router.addRoute({
      name: 'settle-layout-b',
      path: '/settle-layout-b',
      meta: {
        // @ts-expect-error dynamically-added layout is not typed
        layout: 'settle-layout-b',
        pageTransition: { name: 'page', mode: 'out-in' as const, duration: 10 },
      },
      component: defineComponent({
        async setup () {
          await new Promise(resolve => setTimeout(resolve, 10))
          return () => h('div', 'Page B')
        },
      }),
    })

    const el = await mountSuspended({
      setup: () => () => h(NuxtLayout, {}, { default: () => h(NuxtPage) }),
    }, { global: { stubs: { transition: false } } })

    await navigateTo('/settle-layout-a')
    await flushPromises()
    await expect.poll(() => el.html()).toContain('Page A')

    await navigateTo('/settle-layout-b')
    await flushPromises()
    await expect.poll(() => el.html()).toContain('Page B')

    await expect.poll(() => nuxtApp['~transitionPromise']).toBeUndefined()

    const scrollTo = vi.spyOn(globalThis, 'scrollTo').mockImplementation(() => {})
    await navigateTo('/settle-layout-a')
    await expect.poll(() => scrollTo.mock.calls.length).toBeGreaterThan(0)

    scrollTo.mockRestore()
    el.unmount()
    router.removeRoute('settle-layout-a')
    router.removeRoute('settle-layout-b')
    delete layouts['settle-layout-a']
    delete layouts['settle-layout-b']
  })
})

describe('NuxtLayout nested layout route sync (#32904)', () => {
  let router: ReturnType<typeof useRouter>
  let resolveDeferredPage: () => void
  let el: VueWrapper

  const addedLayouts = ['x-full', 'x-default', 'x-secondary']
  const addedPages = ['x-a', 'x-b']

  beforeAll(async () => {
    router = useRouter()

    layouts['x-full'] = defineComponent({
      setup (_, ctx) {
        const route = useRoute()
        return () => h('div', {}, [
          h('span', { 'data-testid': 'full-route' }, String(route.name)),
          ...ctx.slots.default?.() || [],
        ])
      },
    })

    layouts['x-default'] = defineComponent({
      setup (_, ctx) {
        const route = useRoute()
        return () => h(NuxtLayout, { name: 'x-full' }, {
          default: () => [
            h('span', { 'data-testid': 'default-route' }, String(route.name)),
            ...ctx.slots.default?.() || [],
          ],
        })
      },
    })

    layouts['x-secondary'] = defineComponent({
      setup (_, ctx) {
        const route = useRoute()
        return () => h('div', {}, [
          h('span', { 'data-testid': 'secondary-route' }, String(route.name)),
          ...ctx.slots.default?.() || [],
        ])
      },
    })

    router.addRoute({
      name: 'x-a',
      path: '/x-a',
      // @ts-expect-error dynamically-added layout is not typed
      meta: { layout: 'x-default' },
      component: defineComponent({
        setup () {
          return () => h('div', { 'data-testid': 'page-a' }, 'A')
        },
      }),
    })

    router.addRoute({
      name: 'x-b',
      path: '/x-b',
      // @ts-expect-error dynamically-added layout is not typed
      meta: { layout: 'x-secondary' },
      component: defineComponent({
        async setup () {
          await new Promise<void>((resolve) => {
            resolveDeferredPage = resolve
          })
          return () => h('div', { 'data-testid': 'page-b' }, 'B')
        },
      }),
    })

    el = await mountSuspended({ setup: () => () => h(NuxtLayout, {}, { default: () => h(NuxtPage) }) })
  })

  afterAll(() => {
    el.unmount()
    for (const layout of addedLayouts) {
      delete layouts[layout]
    }
    for (const page of addedPages) {
      router.removeRoute(page)
    }
  })

  it('does not update inner nested layout route before the suspended destination page resolves', async () => {
    const nuxtApp = useNuxtApp()

    await navigateTo('/x-a')
    await flushPromises()

    expect.soft(el.get('[data-testid="full-route"]').text()).toBe('x-a')
    expect.soft(el.get('[data-testid="default-route"]').text()).toBe('x-a')

    await navigateTo('/x-b')
    await flushPromises()

    expect.soft(el.get('[data-testid="default-route"]').text()).toBe('x-a')
    expect.soft(el.get('[data-testid="page-a"]').text()).toBe('A')
    expect(el.get('[data-testid="full-route"]').text()).toBe('x-a')

    resolveDeferredPage()
    await new Promise<void>(resolve => nuxtApp.hooks.hookOnce('page:finish', () => resolve()))
    await flushPromises()

    expect.soft(el.get('[data-testid="secondary-route"]').text()).toBe('x-b')
    expect.soft(el.get('[data-testid="page-b"]').text()).toBe('B')
  })
})

function route (path: string, meta: Record<string, unknown> = {}) {
  return { path, meta } as unknown as RouteLocationNormalizedLoaded
}

describe('resolveLayoutName', () => {
  it('defaults to `default` when nothing is defined', () => {
    expect(resolveLayoutName(route('/'))).toBe('default')
  })

  it('resolves the layout defined in route meta', () => {
    expect(resolveLayoutName(route('/', { layout: 'from-meta' }))).toBe('from-meta')
  })

  it('prefers an explicit name over route meta', () => {
    expect(resolveLayoutName(route('/', { layout: 'from-meta' }), 'explicit')).toBe('explicit')
  })

  it('keeps the layout disabled when set to `false`', () => {
    expect(resolveLayoutName(route('/', { layout: false }))).toBe(false)
  })
})

describe('useLayout', () => {
  it('falls back to the layout resolved for the current route', async () => {
    const wrapper = await mountSuspended(defineComponent({
      setup: () => () => h('div', useLayout().value as string),
    }))
    expect(wrapper.text()).toBe('default')
  })
})

describe('NuxtLayout SSR scopeId (#32533)', () => {
  const addedLayouts = ['scope-single', 'scope-inherit-false', 'scope-fragment']
  let seenAttrs: Record<string, unknown>[] = []

  beforeAll(() => {
    layouts['scope-single'] = defineComponent({
      name: 'ScopeSingleLayout',
      setup (_props, ctx) {
        seenAttrs.push({ ...ctx.attrs })
        return undefined
      },
      ssrRender (_ctx: unknown, push: (html: string) => void, parent: ComponentInternalInstance, attrs: Record<string, unknown>) {
        push(`<div${ssrRenderAttrs(mergeProps({ class: 'scoped-layout' }, attrs))}>`)
        ssrRenderSlot(_ctx.$slots, 'default', {}, null, push, parent)
        push('</div>')
      },
      render () {
        return h('div', { class: 'scoped-layout' }, [renderSlot(this.$slots, 'default')])
      },
    })

    layouts['scope-inherit-false'] = defineComponent({
      name: 'ScopeInheritFalseLayout',
      inheritAttrs: false,
      setup (_props, ctx) {
        seenAttrs.push({ ...ctx.attrs })
        return undefined
      },
      ssrRender (_ctx: unknown, push: (html: string) => void, parent: ComponentInternalInstance, attrs: Record<string, unknown>) {
        push(`<div${ssrRenderAttrs(mergeProps({ class: 'scoped-layout' }, attrs))}>`)
        ssrRenderSlot(_ctx.$slots, 'default', {}, null, push, parent)
        push('</div>')
      },
      render () {
        return h('div', { class: 'scoped-layout' }, [renderSlot(this.$slots, 'default')])
      },
    })

    layouts['scope-fragment'] = defineComponent({
      name: 'ScopeFragmentLayout',
      ssrRender (_ctx: unknown, push: (html: string) => void, parent: ComponentInternalInstance) {
        push('<!--[--><div class="l1">')
        ssrRenderSlot(_ctx.$slots, 'default', {}, null, push, parent)
        push('</div><div class="l2">sibling</div><!--]-->')
      },
      render () {
        return [
          h('div', { class: 'l1' }, [renderSlot(this.$slots, 'default')]),
          h('div', { class: 'l2' }, 'sibling'),
        ]
      },
    })
  })

  beforeEach(() => {
    seenAttrs = []
  })

  afterAll(() => {
    for (const name of addedLayouts) {
      delete layouts[name]
    }
  })

  const Wrapper = defineComponent({
    name: 'ScopedWrapper',
    __scopeId: 'data-v-wrap',
    ssrRender (_ctx: unknown, push: (html: string) => void, parent: ComponentInternalInstance, attrs: Record<string, unknown>) {
      push(`<div${ssrRenderAttrs(mergeProps({ class: 'wrap' }, attrs))}>`)
      ssrRenderSlot(_ctx.$slots, 'default', {}, null, push, parent, 'data-v-wrap-s')
      push('</div>')
    },
    render () {
      return h('div', { class: 'wrap' }, [renderSlot(this.$slots, 'default')])
    },
  })

  async function renderScoped (shape: 'single' | 'fragment' | 'slotted', layoutName: string | false = 'scope-single') {
    const warnings: string[] = []
    const App = defineComponent({
      name: 'ScopedApp',
      __scopeId: 'data-v-app',
      ssrRender (_ctx: unknown, push: (html: string) => void, parent: ComponentInternalInstance, attrs: Record<string, unknown>) {
        const defaultSlot = withCtx((_slotProps: unknown, slotPush?: (html: string) => void, _parent?: ComponentInternalInstance, scopeId?: string) => {
          if (slotPush) {
            slotPush(`<p${scopeId ?? ''}>page</p>`)
          } else {
            return [h('p', 'page')]
          }
        })
        if (shape === 'single') {
          push(ssrRenderComponent(NuxtLayout, mergeProps(attrs, { name: layoutName }), { default: defaultSlot }, parent))
        } else if (shape === 'fragment') {
          push('<!--[--><span class="ann"></span>')
          push(ssrRenderComponent(NuxtLayout, { name: layoutName }, { default: defaultSlot }, parent))
          push('<!--]-->')
        } else {
          push(ssrRenderComponent(Wrapper, attrs, {
            default: withCtx((_slotProps: unknown, slotPush?: (html: string) => void, slotParent?: ComponentInternalInstance, scopeId?: string) => {
              if (slotPush) {
                slotPush(ssrRenderComponent(NuxtLayout, { name: layoutName }, { default: defaultSlot }, slotParent, scopeId))
              } else {
                return [h(NuxtLayout, { name: layoutName }, { default: defaultSlot })]
              }
            }),
          }, parent))
        }
      },
      render () {
        const layoutNode = h(NuxtLayout, { name: layoutName }, { default: () => [h('p', 'page')] })
        if (shape === 'single') { return layoutNode }
        if (shape === 'fragment') { return [h('span', { class: 'ann' }), layoutNode] }
        return h(Wrapper, null, { default: () => [layoutNode] })
      },
    })

    const nuxtApp = useNuxtApp()
    const app = createSSRApp(App)
    // Mounting outside NuxtRoot omits PageRouteSymbol, so ignore that unrelated warning.
    app.config.warnHandler = (msg) => {
      if (msg !== 'injection "Symbol(route)" not found.') {
        warnings.push(msg)
      }
    }
    Object.assign(app._context.provides, nuxtApp.vueApp._context.provides)
    const html = await nuxtApp.runWithContext(() => renderToString(app))
    return { html, warnings, App }
  }

  it.each(['single', 'fragment', 'slotted'] as const)('forwards parent scopeId onto the layout root during SSR for %s app shape', async (shape) => {
    const { html, warnings, App } = await renderScoped(shape, 'scope-single')
    const root = document.createElement('div')
    root.innerHTML = html

    const layoutEl = root.querySelector('.scoped-layout')
    expect(layoutEl?.hasAttribute('data-v-app')).toBe(true)
    if (shape === 'slotted') {
      expect(layoutEl?.hasAttribute('data-v-wrap-s')).toBe(true)
      expect(layoutEl?.hasAttribute('data-v-wrap')).toBe(false)
    }
    expect(seenAttrs).toEqual([{}])
    expect(warnings).toEqual([])

    // Verify client hydration preserves the SSR scopeId attribute without warnings.
    const nuxtApp = useNuxtApp()
    const clientWarnings: string[] = []
    const clientApp = createSSRApp(App)
    clientApp.config.warnHandler = (msg) => {
      if (msg !== 'injection "Symbol(route)" not found.') {
        clientWarnings.push(msg)
      }
    }
    Object.assign(clientApp._context.provides, nuxtApp.vueApp._context.provides)
    document.body.appendChild(root)
    nuxtApp.runWithContext(() => clientApp.mount(root))
    await flushPromises()
    expect(root.querySelector('.scoped-layout')?.hasAttribute('data-v-app')).toBe(true)
    expect(clientWarnings).toEqual([])
    clientApp.unmount()
    root.remove()
  })

  it('forwards parent scopeId when the layout has inheritAttrs: false without polluting attrs', async () => {
    const { html, warnings } = await renderScoped('single', 'scope-inherit-false')
    const root = document.createElement('div')
    root.innerHTML = html
    expect(root.querySelector('.scoped-layout')?.hasAttribute('data-v-app')).toBe(true)
    expect(seenAttrs).toEqual([{}])
    expect(warnings).toEqual([])
  })

  it('does not warn about extraneous attributes on fragment layouts', async () => {
    const { warnings } = await renderScoped('single', 'scope-fragment')
    expect(warnings).toEqual([])
  })

  it('keeps slot content scoped when layout name is false', async () => {
    const { html, warnings } = await renderScoped('single', false)
    expect(html).toContain('<p data-v-app>page</p>')
    expect(warnings).toEqual([])
  })
})
