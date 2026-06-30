import { jwtDecode } from 'jwt-decode'
import { baseUrl } from './utils'
import config from './config'
import { removeHomeCache } from './utils/removeHomeCache'

// config sent from server may contain authentication info, for example when the user is authenticated
// by a reverse proxy request header
if (config.auth) {
  try {
    storeAuthenticationInfo(config.auth)
  } catch (e) {
    // eslint-disable-next-line no-console
    console.log(e)
  }
}

// sessionStorage timestamp of the last ext-auth reload. Survives the reload, so it caps us
// to a single reload per cooldown window: a concurrent burst of 401s, plus the brief
// proxy-session-propagation window right after re-auth, collapse into ONE reload instead of
// a reload loop / flicker. The window is short so a genuinely later expiry still recovers.
const EXT_AUTH_RELOAD_KEY = 'ext-auth-reload-at'
const EXT_AUTH_RELOAD_COOLDOWN_MS = 12 * 1000

// True from the instant we trigger a reload until the page actually navigates away (resets
// to false on the fresh reloaded page). Sibling 401s arriving during that window are held
// silently so react-admin never flashes a "Server communication error" toast on a page
// that is already on its way out. Exported reset is for tests only (jsdom never reloads).
let reloadInFlight = false
export const resetExtAuthReloadState = () => {
  reloadInFlight = false
}

const isNetworkError = (error) => {
  const msg = error?.message || ''
  return msg === 'Failed to fetch' || msg.includes('NetworkError')
}

// When auth is handled by a reverse proxy (ExtAuth), an expired upstream session reaches
// the SPA either as a 401 (when the proxy rewrites the IdP's 302 challenge to a 401, e.g.
// Caddy's `replace_status`) or as a network/opaque error (when the proxy issues a
// cross-origin 302 the browser refuses to expose to fetch). In both cases the SPA cannot
// follow the IdP redirect from an XHR — only a full-page navigation re-triggers the proxy's
// auth challenge and returns the user to the app. So navigate the whole window once.
const reloadForExtAuth = () => {
  // A re-auth navigation is already underway for this expiry; the page is leaving. Stay
  // silent (never-resolving) so no error toast flashes before the navigation completes.
  if (reloadInFlight) {
    return new Promise(() => {})
  }
  // We navigated very recently and auth is still failing (post-reload echo or the IdP is
  // genuinely down). Settle the error with Promise.resolve() — do NOT reject (react-admin
  // would call logout(), which for ext-auth navigates to config.extAuthLogoutURL, the IdP
  // *invalidation* flow, destroying the SSO session and landing on the IdP dashboard) and
  // do NOT hang with a never-resolving promise (that pins react-admin queries on a
  // permanent loading skeleton). Resolving avoids a navigation loop / flicker.
  const now = Date.now()
  const last = Number(sessionStorage.getItem(EXT_AUTH_RELOAD_KEY) || 0)
  if (now - last < EXT_AUTH_RELOAD_COOLDOWN_MS) {
    return Promise.resolve()
  }
  reloadInFlight = true
  sessionStorage.setItem(EXT_AUTH_RELOAD_KEY, String(now))
  removeItems()
  // IMPORTANT: a plain window.location.reload() does NOT work here. Navidrome is a PWA and
  // its service worker (scope `<base>/app/`) serves the app shell from cache, so a reload
  // of /app/ never reaches the reverse proxy and the expired session is never re-challenged
  // (the request is satisfied offline-first). Navigate to the app ROOT instead: it is
  // OUTSIDE the service-worker scope, so the browser goes to the network, the proxy issues
  // its IdP challenge, and after re-auth Navidrome redirects back into /app/.
  window.location.replace(baseUrl('/'))
  // Halt further handling while the navigation happens.
  return new Promise(() => {})
}

function storeAuthenticationInfo(authInfo) {
  authInfo.token && localStorage.setItem('token', authInfo.token)
  localStorage.setItem('userId', authInfo.id)
  localStorage.setItem('name', authInfo.name)
  localStorage.setItem('username', authInfo.username)
  authInfo.avatar && localStorage.setItem('avatar', authInfo.avatar)
  localStorage.setItem('role', authInfo.isAdmin ? 'admin' : 'regular')
  localStorage.setItem('subsonic-salt', authInfo.subsonicSalt)
  localStorage.setItem('subsonic-token', authInfo.subsonicToken)
  localStorage.setItem('is-authenticated', 'true')
}

const authProvider = {
  login: ({ username, password }) => {
    let url = baseUrl('/auth/login')
    if (config.firstTime) {
      url = baseUrl('/auth/createAdmin')
    }
    const request = new Request(url, {
      method: 'POST',
      body: JSON.stringify({ username, password }),
      headers: new Headers({ 'Content-Type': 'application/json' }),
    })
    return fetch(request)
      .then((response) => {
        if (response.status < 200 || response.status >= 300) {
          throw new Error(response.statusText)
        }
        return response.json()
      })
      .then((response) => {
        jwtDecode(response.token) // Validate token
        storeAuthenticationInfo(response)
        // Avoid "going to create admin" dialog after logout/login without a refresh
        config.firstTime = false
        removeHomeCache()
        return response
      })
      .catch((error) => {
        if (isNetworkError(error)) {
          throw new Error('errors.network_error')
        }

        throw new Error(error)
      })
  },

  logout: () => {
    removeItems()
    if (config.extAuthLogoutURL) {
      window.location.href = config.extAuthLogoutURL
      return Promise.resolve(false)
    }
    return Promise.resolve()
  },

  checkAuth: () =>
    localStorage.getItem('is-authenticated')
      ? Promise.resolve()
      : Promise.reject(),

  checkError: (error) => {
    const status = error?.status
    // Under reverse-proxy auth, both a 401 and a network/opaque error mean the upstream
    // session expired. Reload so the proxy can re-challenge instead of dropping the user
    // on a Navidrome login form it never uses.
    if (config.extAuthLogoutURL && (status === 401 || isNetworkError(error))) {
      return reloadForExtAuth()
    }
    if (status === 401) {
      removeItems()
      return Promise.reject()
    }
    return Promise.resolve()
  },

  getPermissions: () => {
    const role = localStorage.getItem('role')
    return role ? Promise.resolve(role) : Promise.reject()
  },

  getIdentity: () => {
    return Promise.resolve({
      id: localStorage.getItem('username'),
      fullName: localStorage.getItem('name'),
      avatar: localStorage.getItem('avatar'),
    })
  },
}

const removeItems = () => {
  localStorage.removeItem('token')
  localStorage.removeItem('userId')
  localStorage.removeItem('name')
  localStorage.removeItem('username')
  localStorage.removeItem('avatar')
  localStorage.removeItem('role')
  localStorage.removeItem('subsonic-salt')
  localStorage.removeItem('subsonic-token')
  localStorage.removeItem('is-authenticated')
}

export default authProvider
