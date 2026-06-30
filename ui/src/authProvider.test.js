import authProvider, { resetExtAuthReloadState } from './authProvider'
import config from './config'

const EXT_AUTH_RELOAD_KEY = 'ext-auth-reload-at'

describe('authProvider.checkError', () => {
  let replaceMock
  let originalLocation

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    resetExtAuthReloadState()
    localStorage.setItem('is-authenticated', 'true')
    config.extAuthLogoutURL = undefined
    config.baseURL = ''
    replaceMock = vi.fn()
    originalLocation = window.location
    // jsdom's location is non-configurable, so replace the whole object.
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { href: 'https://music.example.com/app/', replace: replaceMock },
    })
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
  })

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation,
    })
    vi.restoreAllMocks()
  })

  describe('without external auth', () => {
    it('rejects and clears state on 401, without navigating', async () => {
      await expect(
        authProvider.checkError({ status: 401 }),
      ).rejects.toBeUndefined()
      expect(localStorage.getItem('is-authenticated')).toBeNull()
      expect(replaceMock).not.toHaveBeenCalled()
    })

    it('resolves on a network error (no proxy to re-challenge)', async () => {
      await expect(
        authProvider.checkError({ message: 'Failed to fetch' }),
      ).resolves.toBeUndefined()
      expect(replaceMock).not.toHaveBeenCalled()
    })

    it('resolves on non-auth errors', async () => {
      await expect(
        authProvider.checkError({ status: 500 }),
      ).resolves.toBeUndefined()
    })
  })

  describe('with external auth (extAuthLogoutURL set)', () => {
    beforeEach(() => {
      config.extAuthLogoutURL = 'https://idp.example.com/logout'
    })

    it('navigates to the app root (outside the SW scope) on 401 to re-challenge', () => {
      authProvider.checkError({ status: 401 })
      // Must be the ROOT, not a reload of /app/: the service worker serves /app/ from
      // cache, so only a request outside its scope reaches the proxy to re-auth.
      expect(replaceMock).toHaveBeenCalledTimes(1)
      expect(replaceMock).toHaveBeenCalledWith('/')
      expect(localStorage.getItem('is-authenticated')).toBeNull()
      expect(sessionStorage.getItem(EXT_AUTH_RELOAD_KEY)).toBe('1000000')
    })

    it('navigates on a network error (opaque cross-origin redirect)', () => {
      authProvider.checkError({
        message: 'NetworkError when attempting to fetch resource',
      })
      expect(replaceMock).toHaveBeenCalledTimes(1)
      expect(replaceMock).toHaveBeenCalledWith('/')
    })

    it('holds sibling 401s silently while a navigation is in flight (no toast, no 2nd nav)', async () => {
      authProvider.checkError({ status: 401 })
      expect(replaceMock).toHaveBeenCalledTimes(1)

      // A sibling 401 from the same expiry burst, while the page is navigating away. It must
      // neither navigate again nor settle (resolve/reject) — a settled error would flash a
      // "Server communication error" toast on a page that is already unloading.
      const sibling = authProvider.checkError({ status: 401 })
      const outcome = await Promise.race([
        sibling.then(
          () => 'resolved',
          () => 'rejected',
        ),
        new Promise((r) => setTimeout(() => r('pending'), 40)),
      ])
      expect(outcome).toBe('pending')
      expect(replaceMock).toHaveBeenCalledTimes(1)
    })

    it('resolves (no nav, no logout) for a post-reload echo within the cooldown', async () => {
      authProvider.checkError({ status: 401 })
      expect(replaceMock).toHaveBeenCalledTimes(1)

      // Simulate the fresh page after the navigation: the in-flight flag resets, but the
      // sessionStorage timestamp persists. A 401 here (proxy session still propagating, or
      // IdP still down) must settle quietly — not navigate again (flicker) and not reject.
      resetExtAuthReloadState()
      Date.now.mockReturnValue(1_005_000)
      await expect(
        authProvider.checkError({ status: 401 }),
      ).resolves.toBeUndefined()
      expect(replaceMock).toHaveBeenCalledTimes(1)
    })

    it('navigates again for a genuinely later expiry after the cooldown', () => {
      authProvider.checkError({ status: 401 })
      expect(replaceMock).toHaveBeenCalledTimes(1)

      resetExtAuthReloadState()
      Date.now.mockReturnValue(1_013_000) // > 12s later
      authProvider.checkError({ status: 401 })
      expect(replaceMock).toHaveBeenCalledTimes(2)
    })

    it('does not navigate on non-auth errors', async () => {
      await expect(
        authProvider.checkError({ status: 500 }),
      ).resolves.toBeUndefined()
      expect(replaceMock).not.toHaveBeenCalled()
    })
  })
})
